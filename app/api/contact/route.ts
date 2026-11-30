import { NextResponse } from 'next/server'
import { Resend } from 'resend'
import {
  EMAIL_RE,
  NO_STORE_HEADERS,
  createRateLimiter,
  getClientIp,
  isSameOrigin,
} from '@/lib/request-guards'

// Where contact-form messages are delivered, and the address they are sent
// from. The sender's domain must be verified in Resend.
const DEFAULT_TO = 'contact@empowermg.org'
const DEFAULT_FROM = 'Empower Ministry Group Website <website@empowermg.org>'

const MAX_NAME_LENGTH = 120
const MAX_MESSAGE_LENGTH = 5000

const isRateLimited = createRateLimiter({
  windowMs: 10 * 60 * 1000, // 10 minutes
  maxRequests: 5,
})

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function json(body: Record<string, unknown>, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE_HEADERS, ...extraHeaders } })
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return json({ error: 'Forbidden origin' }, 403)
  }

  const rateLimit = isRateLimited(getClientIp(request))
  if (rateLimit.limited) {
    return json(
      { error: 'Too many messages. Please try again later.' },
      429,
      { 'Retry-After': String(rateLimit.retryAfterSeconds) }
    )
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return json({ error: 'Invalid request body' }, 400)
  }
  const payload = body as Record<string, unknown>

  // Honeypot: real visitors never see or fill this field. Report success so
  // bots get no signal, but send nothing.
  if (typeof payload.website === 'string' && payload.website.trim() !== '') {
    return json({ success: true })
  }

  // Strip line breaks from the name: it is used in the email subject.
  const name = typeof payload.name === 'string' ? payload.name.replace(/[\r\n\t]+/g, ' ').trim() : ''
  if (!name || name.length > MAX_NAME_LENGTH) {
    return json({ error: 'Please enter your name.' }, 400)
  }

  const email = typeof payload.email === 'string' ? payload.email.trim() : ''
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return json({ error: 'Please enter a valid email address.' }, 400)
  }

  const message = typeof payload.message === 'string' ? payload.message.trim() : ''
  if (!message) {
    return json({ error: 'Please enter a message.' }, 400)
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: `Please keep your message under ${MAX_MESSAGE_LENGTH} characters.` }, 400)
  }

  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    console.error('RESEND_API_KEY is not configured')
    return json({ error: 'The contact form is not available right now. Please email us directly.' }, 500)
  }

  try {
    const resend = new Resend(apiKey)
    const { error } = await resend.emails.send({
      from: process.env.CONTACT_FROM_EMAIL || DEFAULT_FROM,
      to: process.env.CONTACT_TO_EMAIL || DEFAULT_TO,
      replyTo: email,
      subject: `Website contact form: ${name}`,
      text: `Name: ${name}\nEmail: ${email}\n\n${message}`,
      html: [
        `<p><strong>Name:</strong> ${escapeHtml(name)}</p>`,
        `<p><strong>Email:</strong> ${escapeHtml(email)}</p>`,
        `<p style="white-space: pre-wrap">${escapeHtml(message)}</p>`,
      ].join('\n'),
    })

    if (error) {
      console.error('Resend error:', error)
      return json({ error: 'We could not send your message. Please try again or email us directly.' }, 502)
    }

    return json({ success: true })
  } catch (err) {
    console.error('Contact route error:', err)
    return json({ error: 'We could not send your message. Please try again or email us directly.' }, 500)
  }
}
