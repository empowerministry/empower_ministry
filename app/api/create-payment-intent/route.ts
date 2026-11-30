import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import {
  EMAIL_RE,
  NO_STORE_HEADERS,
  createRateLimiter,
  getClientIp,
  isSameOrigin,
} from '@/lib/request-guards'

const MONTHLY_PRODUCT_PURPOSE = 'monthly_donation'

const isRateLimited = createRateLimiter({
  windowMs: 10 * 60 * 1000, // 10 minutes
  maxRequests: 10,
})

let cachedMonthlyProductId: string | null = null

function getStripeClient(): Stripe | null {
  const secretKey = process.env.STRIPE_SECRET_KEY
  if (!secretKey) return null
  return new Stripe(secretKey)
}

type InvoiceWithConfirmationSecret = Stripe.Invoice & {
  confirmation_secret: { client_secret: string; type: string } | null
}

// A donor who goes back and changes the amount or their details starts a new
// monthly attempt. Without cleanup, every attempt leaves another Customer and
// another incomplete Subscription in Stripe.
//
// The browser sends back the id and client secret of its own previous attempt.
// Knowing the client secret proves the caller created that attempt, so it is
// safe to cancel it and reuse its Customer. We never look customers up by
// email: this endpoint is unauthenticated, and attaching a stranger's request
// to an existing Customer could expose that Customer's saved payment methods.
//
// Returns the Customer id to reuse, or null to create a fresh one. Any
// failure here falls back to null so it can never block a donation.
async function releasePreviousAttempt(stripe: Stripe, previous: unknown): Promise<string | null> {
  if (!previous || typeof previous !== 'object') return null
  const { subscriptionId, clientSecret } = previous as Record<string, unknown>
  if (typeof subscriptionId !== 'string' || !/^sub_[A-Za-z0-9]{1,64}$/.test(subscriptionId)) return null
  if (typeof clientSecret !== 'string' || clientSecret.length < 20 || clientSecret.length > 300) return null

  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['latest_invoice.confirmation_secret'],
    })
    // Only ever touch an attempt that was never paid.
    if (subscription.status !== 'incomplete') return null

    const invoice = subscription.latest_invoice
    if (typeof invoice !== 'object' || invoice === null) return null
    const expectedSecret = (invoice as InvoiceWithConfirmationSecret).confirmation_secret?.client_secret
    if (!expectedSecret || expectedSecret !== clientSecret) return null

    await stripe.subscriptions.cancel(subscription.id)
    return typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id
  } catch (error) {
    console.warn('Could not release previous monthly attempt; creating a new customer:', error)
    return null
  }
}

async function getOrCreateMonthlyDonationProduct(stripe: Stripe): Promise<string> {
  if (process.env.STRIPE_MONTHLY_DONATION_PRODUCT_ID) {
    return process.env.STRIPE_MONTHLY_DONATION_PRODUCT_ID
  }
  if (cachedMonthlyProductId) {
    return cachedMonthlyProductId
  }

  try {
    const found = await stripe.products.search({
      query: `active:'true' AND metadata['purpose']:'${MONTHLY_PRODUCT_PURPOSE}'`,
      limit: 1,
    })
    if (found.data[0]?.id) {
      cachedMonthlyProductId = found.data[0].id
      return cachedMonthlyProductId
    }
  } catch (searchError) {
    console.warn('Stripe product search unavailable, creating monthly donation product:', searchError)
  }

  const product = await stripe.products.create({
    name: 'Monthly Donation to Empower Ministry Group',
    description: 'Recurring monthly donation to Empower Ministry Group',
    metadata: {
      purpose: MONTHLY_PRODUCT_PURPOSE,
    },
  })
  cachedMonthlyProductId = product.id
  return product.id
}

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json(
      { error: 'Forbidden origin' },
      { status: 403, headers: NO_STORE_HEADERS }
    )
  }

  const rateLimit = isRateLimited(getClientIp(request))
  if (rateLimit.limited) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again later.' },
      {
        status: 429,
        headers: {
          ...NO_STORE_HEADERS,
          'Retry-After': String(rateLimit.retryAfterSeconds),
        },
      }
    )
  }

  const stripe = getStripeClient()
  if (!stripe) {
    console.error('STRIPE_SECRET_KEY is not configured')
    return NextResponse.json(
      { error: 'Payment service is not configured' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }

  try {
    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const payload = body as Record<string, unknown>
    const amount = payload.amount
    const donationType = payload.donationType
    const isAnonymous = payload.isAnonymous === true

    if (
      typeof amount !== 'number' ||
      !Number.isFinite(amount) ||
      amount < 1 ||
      amount > 1_000_000
    ) {
      return NextResponse.json(
        { error: 'Invalid amount' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const rawEmail = payload.email
    const email = typeof rawEmail === 'string' ? rawEmail.trim() : ''
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
      return NextResponse.json(
        { error: 'Invalid email' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    const rawName = payload.name
    const name = typeof rawName === 'string' ? rawName.replace(/[\r\n\t]+/g, ' ').trim() : ''
    if (!name || name.length > 120) {
      return NextResponse.json(
        { error: 'Valid name is required' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    if (donationType !== 'monthly' && donationType !== 'one-time') {
      return NextResponse.json(
        { error: 'Invalid donation type' },
        { status: 400, headers: NO_STORE_HEADERS }
      )
    }

    // Convert to cents
    const amountInCents = Math.round(amount * 100)

    if (donationType === 'monthly') {
      // For recurring donations, use the incomplete-subscription pattern so
      // the donor can confirm payment via the embedded Payment Element on
      // our own page (no Checkout redirect).
      const customerMetadata = { isAnonymous: isAnonymous ? 'true' : 'false' }
      let customerId = await releasePreviousAttempt(stripe, payload.previousAttempt)
      if (customerId) {
        try {
          // The donor may have edited their details since the last attempt.
          await stripe.customers.update(customerId, {
            email,
            name: isAnonymous ? '' : name,
            metadata: customerMetadata,
          })
        } catch (error) {
          console.warn('Could not update reused customer; creating a new one:', error)
          customerId = null
        }
      }
      if (!customerId) {
        const customer = await stripe.customers.create({
          email,
          name: isAnonymous ? undefined : name,
          metadata: customerMetadata,
        })
        customerId = customer.id
      }

      // Reuse a single Stripe Product for all monthly donations instead of
      // creating a new Product per request.
      const productId = await getOrCreateMonthlyDonationProduct(stripe)

      const subscription = await stripe.subscriptions.create({
        customer: customerId,
        items: [
          {
            price_data: {
              currency: 'usd',
              product: productId,
              unit_amount: amountInCents,
              recurring: { interval: 'month' },
            },
          },
        ],
        payment_behavior: 'default_incomplete',
        payment_settings: { save_default_payment_method: 'on_subscription' },
        expand: ['latest_invoice.confirmation_secret'],
        metadata: {
          donationType: 'monthly',
          donorName: isAnonymous ? 'Anonymous' : name,
          isAnonymous: isAnonymous ? 'true' : 'false',
        },
      })

      if (
        typeof subscription.latest_invoice !== 'object' ||
        subscription.latest_invoice === null
      ) {
        console.error('Subscription latest_invoice was not expanded', {
          subscriptionId: subscription.id,
          latestInvoiceType: typeof subscription.latest_invoice,
        })
        return NextResponse.json(
          { error: 'Could not initialize subscription payment' },
          { status: 500, headers: NO_STORE_HEADERS }
        )
      }

      const invoice = subscription.latest_invoice as InvoiceWithConfirmationSecret
      const clientSecret = invoice.confirmation_secret?.client_secret ?? null

      if (!clientSecret) {
        console.error('Subscription invoice has no confirmation_secret', {
          subscriptionId: subscription.id,
          invoiceId: invoice.id,
        })
        return NextResponse.json(
          { error: 'Could not initialize subscription payment' },
          { status: 500, headers: NO_STORE_HEADERS }
        )
      }

      return NextResponse.json(
        {
          clientSecret,
          donationType: 'monthly',
          subscriptionId: subscription.id,
        },
        { headers: NO_STORE_HEADERS }
      )
    } else {
      // For one-time donations, create a PaymentIntent. Stripe sends its
      // built-in receipt automatically when receipt_email is set.
      const paymentIntent = await stripe.paymentIntents.create({
        amount: amountInCents,
        currency: 'usd',
        automatic_payment_methods: { enabled: true },
        receipt_email: email,
        metadata: {
          donationType: 'one-time',
          isAnonymous: isAnonymous ? 'true' : 'false',
          donorName: isAnonymous ? 'Anonymous' : name,
          donorEmail: email,
        },
      })

      return NextResponse.json(
        {
          clientSecret: paymentIntent.client_secret,
          donationType: 'one-time',
        },
        { headers: NO_STORE_HEADERS }
      )
    }
  } catch (error) {
    console.error('Payment error:', error)
    return NextResponse.json(
      { error: 'Error creating payment' },
      { status: 500, headers: NO_STORE_HEADERS }
    )
  }
}
