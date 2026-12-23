import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';

type Locale = 'es' | 'en';

const messages: Record<Locale, Record<string, string>> = {
  es: {
    configError: 'Error de configuración del servidor.',
    invalidPayload: 'Los datos enviados no son válidos.',
    missingFields: 'Faltan campos obligatorios.',
    invalidEmail: 'El correo electrónico no es válido.',
    tooLong: 'Alguno de los campos es demasiado largo.',
    privacyRequired: 'Debes aceptar la política de privacidad.',
    turnstileFailed: 'Verificación de seguridad fallida.',
    turnstileMissing: 'Por favor completa el captcha de seguridad.',
    emailError: 'Error al enviar el correo.',
    success: 'Mensaje enviado con éxito.',
    internalError: 'Error interno del servidor.',
  },
  en: {
    configError: 'Server configuration error.',
    invalidPayload: 'The submitted data is not valid.',
    missingFields: 'Required fields are missing.',
    invalidEmail: 'The email address is not valid.',
    tooLong: 'One of the fields is too long.',
    privacyRequired: 'You must accept the privacy policy.',
    turnstileFailed: 'Security verification failed.',
    turnstileMissing: 'Please complete the security captcha.',
    emailError: 'Error sending the email.',
    success: 'Message sent successfully.',
    internalError: 'Internal server error.',
  },
};

// Generous limits: they only exist to stop abusive payloads.
const LIMITS = { name: 120, email: 200, message: 5000 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// A checked <input type="checkbox"> arrives as "on" through FormData.
const TRUTHY = new Set(['true', 'on', '1', true]);

function getLocale(request: Request): Locale {
  const referer = request.headers.get('referer') || '';
  return referer.includes('/en/') ? 'en' : 'es';
}

/** Escapes user input before embedding it in the HTML email. */
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string,
  );
}

export const POST: APIRoute = async (context) => {
  const lang = getLocale(context.request);
  const t = messages[lang];
  const reply = (message: string, status: number) =>
    new Response(JSON.stringify({ message }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  // 1. Parse the body. Malformed JSON must be a 400, not a 500.
  let payload: unknown;
  try {
    payload = await context.request.json();
  } catch {
    return reply(t.invalidPayload, 400);
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return reply(t.invalidPayload, 400);
  }

  const { name, email, message, privacy, 'cf-turnstile-response': turnstileToken } =
    payload as Record<string, unknown>;

  // 2. Required fields.
  const nameText = typeof name === 'string' ? name.trim() : '';
  const emailText = typeof email === 'string' ? email.trim() : '';
  const messageText = typeof message === 'string' ? message.trim() : '';

  if (!nameText || !emailText || !messageText) {
    return reply(t.missingFields, 400);
  }

  // 3. Format and size validation.
  if (!EMAIL_RE.test(emailText)) {
    return reply(t.invalidEmail, 400);
  }

  if (
    nameText.length > LIMITS.name ||
    emailText.length > LIMITS.email ||
    messageText.length > LIMITS.message
  ) {
    return reply(t.tooLong, 400);
  }

  // 4. The privacy policy is mandatory (the form enforces it, the API must too).
  if (!TRUTHY.has(privacy as string | boolean)) {
    return reply(t.privacyRequired, 400);
  }

  // 5. Server credentials.
  const TURNSTILE_SECRET_KEY = env?.TURNSTILE_SECRET_KEY;
  const RESEND_API_KEY = env?.RESEND_API_KEY;

  if (!TURNSTILE_SECRET_KEY || !RESEND_API_KEY) {
    console.error('Missing API keys in environment.');
    return reply(t.configError, 500);
  }

  // 6. Turnstile is mandatory.
  if (typeof turnstileToken !== 'string' || !turnstileToken) {
    return reply(t.turnstileMissing, 400);
  }

  try {
    const verifyResponse = await fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: TURNSTILE_SECRET_KEY,
          response: turnstileToken,
          remoteip: context.request.headers.get('cf-connecting-ip') ?? undefined,
        }),
      },
    );

    const verifyResult = (await verifyResponse.json()) as { success?: boolean };

    if (!verifyResult?.success) {
      return reply(t.turnstileFailed, 400);
    }
  } catch (error) {
    console.error('Turnstile verification error:', error);
    return reply(t.internalError, 500);
  }

  // 7. Send the email. User input is escaped, never interpolated raw.
  try {
    const resendResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Contacto Web <no-reply@selvaggiesteban.dev>',
        to: ['selvaggiesteban@gmail.com'],
        subject: `Nuevo mensaje de tu web: ${escapeHtml(nameText)}`,
        html: `
          <h2>Nuevo contacto desde SelvaggiEsteban.dev</h2>
          <p><strong>Nombre:</strong> ${escapeHtml(nameText)}</p>
          <p><strong>Email:</strong> ${escapeHtml(emailText)}</p>
          <p><strong>Mensaje:</strong></p>
          <p style="white-space: pre-wrap;">${escapeHtml(messageText)}</p>
          <hr>
          <small>El usuario ha aceptado la política de privacidad.</small>
        `,
      }),
    });

    if (!resendResponse.ok) {
      const errorData = await resendResponse.json().catch(() => ({}));
      console.error('Resend error:', errorData);
      return reply(t.emailError, 500);
    }

    return reply(t.success, 200);
  } catch (error) {
    console.error('Resend request error:', error);
    return reply(t.internalError, 500);
  }
};