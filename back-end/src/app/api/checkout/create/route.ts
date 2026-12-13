/**
 * D2C Checkout: create order (pending payment) and return Stripe Checkout Session URL.
 * Idempotent by Idempotency-Key header. See docs/D2C-planning/implementation-planning/D2C-phase-0-orders-only.md Section 4.
 */

import { NextRequest, NextResponse } from 'next/server';
import { PUBLIC_BODY_LIMITS, readBoundedRequestText, RequestBodyError } from '@/lib/request-body';
import { z } from 'zod';
import storefrontPrice from '../../../../../../shared/storefront-price.json';
import { stripOvernightTestMarker } from '@/lib/messaging/test-order-guard';
import Stripe from 'stripe';
import { supabase } from '@/lib/supabase-client';
import { withIdempotency } from '@/lib/idempotency';
import { calculateCharacterHash, calculatePreviewHash } from '@/lib/character-hash';
import { DEFAULT_BOOK_ID } from '@/lib/order-paths';
import { buildSiblingOrderId } from '@/lib/sibling-order-helpers';
import { INNER_VOICE_NAME_MAX_LENGTH, innerVoiceNameTooLong } from '@/lib/books/inner-voice-name';
import { loadPublishedBookConfigRecord } from '@/lib/books/runtime-book-config';

export const dynamic = 'force-dynamic';

const D2C_DEFAULT_BOOK_ID =
  (process.env.D2C_DEFAULT_BOOK_ID ?? DEFAULT_BOOK_ID).trim() || DEFAULT_BOOK_ID;
const D2C_DEFAULT_FORMAT_ID =
  (process.env.D2C_DEFAULT_FORMAT_ID ?? 'standard').trim() || 'standard';

function trimToString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const INNER_VOICE_CHECKOUT_BOOK_ID = 'book-finding-our-inner-voice';
type CheckoutSelectionIssue = { path: string; message: string };

function inspectInnerVoiceCheckoutSelection(
  rawBody: unknown,
  productInfo: Record<string, unknown>,
  selectedBookId: string,
  selectedFormatId: string,
): { productInfo: Record<string, unknown>; callerVersion: number | undefined; issues: CheckoutSelectionIssue[] } {
  const record = (value: unknown): Record<string, unknown> | null =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const own = (value: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(value, key);
  const raw = record(rawBody) ?? {};
  const accepted = record(raw.product_info) ?? {};
  const unsupported = [
    { path: '', value: raw },
    ...['productInfo', 'bookSpecs', 'book_specs'].map(path => ({ path, value: record(raw[path]) })),
  ];
  const rawIntent = [accepted, ...unsupported.map(source => source.value).filter((value): value is Record<string, unknown> => value !== null)]
    .some(source => ['bookId', 'book_id'].some(key => own(source, key) && trimToString(source[key]) === INNER_VOICE_CHECKOUT_BOOK_ID));
  if (selectedBookId !== INNER_VOICE_CHECKOUT_BOOK_ID && !rawIntent) {
    return { productInfo, callerVersion: undefined, issues: [] };
  }
  const issues: CheckoutSelectionIssue[] = [];
  const normalized = { ...productInfo };
  const fields = ['bookId', 'book_id', 'formatId', 'format_id', 'configVersion', 'config_version'];
  for (const source of unsupported) {
    if (!source.value) continue;
    for (const field of fields) {
      if (own(source.value, field)) issues.push({
        path: source.path ? `${source.path}.${field}` : field,
        message: 'Put book selection fields in product_info.',
      });
    }
  }
  const stringAliases = (keys: string[], selected: string, issuePath: string) => {
    const values: string[] = [];
    for (const key of keys) {
      if (!own(accepted, key)) continue;
      const value = trimToString(accepted[key]);
      if (value === null) {
        issues.push({ path: issuePath, message: 'Enter a nonempty book selection.' });
      } else {
        values.push(value);
        normalized[key] = selected;
      }
    }
    if (new Set(values).size > 1) issues.push({ path: issuePath, message: 'Book selections conflict.' });
  };
  stringAliases(['bookId', 'book_id'], selectedBookId, 'product_info.bookId');
  stringAliases(['formatId', 'format_id'], selectedFormatId, 'product_info.formatId');
  const versions: number[] = [];
  for (const key of ['configVersion', 'config_version']) {
    if (!own(accepted, key)) continue;
    const value = accepted[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      issues.push({ path: 'product_info.configVersion', message: 'Enter a positive whole book version.' });
    } else {
      versions.push(value);
    }
  }
  if (new Set(versions).size > 1) issues.push({ path: 'product_info.configVersion', message: 'Book versions conflict.' });
  return { productInfo: normalized, callerVersion: versions[0], issues };
}

/**
 * Infer clothing style from pronouns (matches Amazon order logic).
 * Default: t-shirt and shorts for neutral/masculine pronouns, dress for feminine.
 */
function inferClothingFromPronouns(pronouns: unknown): string {
  if (pronouns === 'she-her') return 'dress';
  return 't-shirt and shorts';
}

function isAllowedFrontendOrigin(origin: string): boolean {
  return (
    origin === 'https://littleherolabs.com' ||
    origin.endsWith('.littleherolabs.com') ||
    /^https?:\/\/localhost(:\d+)?$/.test(origin)
  );
}

function resolveFrontendOrigin(request: NextRequest): string {
  const configuredOrigin = (process.env.D2C_FRONTEND_ORIGIN ?? '').trim().replace(/\/+$/, '');
  const customerSiteUrl = (process.env.CUSTOMER_SITE_URL ?? '').trim().replace(/\/+$/, '');
  const requestOrigin = (request.headers.get('origin') ?? '').trim().replace(/\/+$/, '');

  if (requestOrigin && isAllowedFrontendOrigin(requestOrigin)) {
    return requestOrigin;
  }

  if (configuredOrigin && isAllowedFrontendOrigin(configuredOrigin)) {
    return configuredOrigin;
  }

  if (customerSiteUrl && isAllowedFrontendOrigin(customerSiteUrl)) {
    return customerSiteUrl;
  }

  return '';
}

function getCorsHeaders(request: NextRequest): Record<string, string> {
  // Purpose: allow the D2C frontend to call this API cross-origin.
  const allowOrigin = resolveFrontendOrigin(request) || '*';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key',
    'Access-Control-Max-Age': '86400',
  };
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(request),
  });
}

const ShippingAddressSchema = z.object({
  name: z.string().min(1),
  phone_number: z.string().min(7).optional(),
  address_line1: z.string().min(1),
  address_line2: z.string().optional(),
  city: z.string().min(1),
  state: z.string().min(1),
  postal_code: z.string().min(1),
  country: z.string().min(1),
});

const SHIPPING_TIER_ENUM = z.enum(['mail', 'ground_home', 'priority_mail', 'expedited', 'express']);
export type ShippingTier = z.infer<typeof SHIPPING_TIER_ENUM>;

/** Base shipping (cents) for 1 book, by tier. Multi-book scales per Lulu/observed data. */
const SHIPPING_BASE_CENTS: Record<ShippingTier, number> = {
  mail: 599,
  ground_home: 1299,
  priority_mail: 1499,
  expedited: 2099,
  express: 3099,
};
/** Extra cents per additional book (2nd, 3rd, …). Lulu express: 1→$30.99, 3→$38.24 ⇒ ~$3.63/book. */
const SHIPPING_INCREMENT_PER_BOOK: Record<ShippingTier, number> = {
  mail: 200,
  ground_home: 250,
  priority_mail: 275,
  expedited: 300,
  express: 363,
};
/** Lulu fulfillment fee per order (cents). Added to shipping line. */
const FULFILLMENT_FEE_CENTS = 75;

/** Shipping + fulfillment total (cents) for Stripe. Must match frontend display. */
function getShippingAndFulfillmentCents(tier: ShippingTier, bookCount: number): number {
  const base = SHIPPING_BASE_CENTS[tier];
  const increment = SHIPPING_INCREMENT_PER_BOOK[tier];
  const extraBooks = Math.max(0, bookCount - 1);
  const shippingCents = base + extraBooks * increment;
  return shippingCents + FULFILLMENT_FEE_CENTS;
}

const SHIPPING_LABEL_BY_TIER: Record<ShippingTier, string> = {
  mail: 'Economy',
  ground_home: 'Ground',
  priority_mail: 'Priority Mail',
  expedited: 'Expedited Shipping',
  express: 'Express Shipping',
};

const CharacterSpecsSchema = z.object({
  childName: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  age: z.union([z.number().int().min(0).max(10), z.string()]).transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v)),
}).passthrough().refine(
  (data) => data.childName || data.name,
  { message: 'Either childName or name is required' }
);

const BookItemSchema = z.object({
  character_specs: CharacterSpecsSchema,
  dedication: z.string().optional(),
});

const ProductInfoSchema = z.object({}).catchall(z.unknown());

const BodySchema = z.object({
  shipping_address: ShippingAddressSchema,
  customer_email: z.string().email(),
  customer_name: z.string().optional(),
  // Single book (backward compat)
  character_specs: CharacterSpecsSchema.optional(),
  dedication: z.string().optional(),
  product_info: ProductInfoSchema.optional(),
  shipping_tier: SHIPPING_TIER_ENUM.optional().default('mail'),
  // Multi-book
  books: z.array(BookItemSchema).min(1).max(5).optional(),
});

const DEFAULT_AMOUNT_CENTS = storefrontPrice.bookPriceCents;

export async function POST(request: NextRequest) {
  const corsHeaders = getCorsHeaders(request);

  // Purpose: always return CORS headers, even on unexpected 500s (prevents browser "Failed to fetch").
  try {
    if (request.method !== 'POST') {
      return NextResponse.json({ error: 'Method not allowed' }, { status: 405, headers: corsHeaders });
    }

    const idempotencyKey = request.headers.get('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
      return NextResponse.json({ error: 'Idempotency-Key header is required' }, { status: 400, headers: corsHeaders });
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBoundedRequestText(request, PUBLIC_BODY_LIMITS.checkout));
    } catch (error) {
      if (error instanceof RequestBodyError) {
        return NextResponse.json({ error: error.message }, { status: error.status, headers: corsHeaders });
      }
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400, headers: corsHeaders });
    }

    let parsed: z.infer<typeof BodySchema>;
    try {
      parsed = BodySchema.parse(body);
    } catch (err) {
      if (err instanceof z.ZodError) {
        const fields = err.issues.map((e) => ({ path: e.path.join('.'), message: e.message }));
        return NextResponse.json({ error: 'Validation failed', fields }, { status: 400, headers: corsHeaders });
      }
      throw err;
    }

    let requestedProductInfo = (parsed.product_info ?? {}) as Record<string, unknown>;
    const requestedBookId =
      trimToString(requestedProductInfo.bookId) ??
      trimToString(requestedProductInfo.book_id) ??
      D2C_DEFAULT_BOOK_ID;
    const requestedFormatId =
      trimToString(requestedProductInfo.formatId) ??
      trimToString(requestedProductInfo.format_id) ??
      D2C_DEFAULT_FORMAT_ID;
    const selection = inspectInnerVoiceCheckoutSelection(body, requestedProductInfo, requestedBookId, requestedFormatId);
    if (selection.issues.length) {
      return NextResponse.json({ error: 'Validation failed', fields: selection.issues }, { status: 400, headers: corsHeaders });
    }
    requestedProductInfo = stripOvernightTestMarker(selection.productInfo);

    if (parsed.shipping_address.country !== 'US') {
      return NextResponse.json(
        { error: 'Validation failed', fields: [{ path: 'shipping_address.country', message: 'Phase 0 supports US only' }] },
        { status: 400, headers: corsHeaders }
      );
    }

    let innerVoicePageCount: number | null = null;
    let innerVoiceConfigVersion: number | null = null;
    if (requestedBookId === INNER_VOICE_CHECKOUT_BOOK_ID) {
      const entries = parsed.books ?? (parsed.character_specs ? [{ character_specs: parsed.character_specs }] : []);
      const fields = entries.flatMap((entry, index) => {
        const name = (entry.character_specs.childName ?? entry.character_specs.name ?? '').trim();
        return innerVoiceNameTooLong(name)
          ? [{ path: parsed.books ? `books.${index}.character_specs.childName` : 'character_specs.childName',
               message: `Name must be ${INNER_VOICE_NAME_MAX_LENGTH} characters or fewer.` }]
          : [];
      });
      if (fields.length) return NextResponse.json({ error: 'Validation failed', fields }, { status: 400, headers: corsHeaders });
      if (process.env.D2C_INNER_VOICE_V2_SALES_ENABLED !== '1') {
        return NextResponse.json({ error: 'This book is not available for checkout yet.' }, { status: 409, headers: corsHeaders });
      }
      try {
        const published = await loadPublishedBookConfigRecord({ bookId: requestedBookId });
        if (published.row.is_active !== true || published.config.version < 2 || published.config.status !== 'active') {
          return NextResponse.json({ error: 'This book is not available for checkout yet.' }, { status: 409, headers: corsHeaders });
        }
        const format = published.config.formats[requestedFormatId];
        if (!format || !format.channels.includes('d2c')) {
          return NextResponse.json({ error: 'This book format is not available for checkout.' }, { status: 409, headers: corsHeaders });
        }
        if (selection.callerVersion !== undefined && selection.callerVersion !== published.config.version) {
          return NextResponse.json({ error: 'The selected book version has changed. Refresh and try again.' }, { status: 409, headers: corsHeaders });
        }
        innerVoicePageCount = format.interior.expectedPageCount;
        innerVoiceConfigVersion = published.config.version;
      } catch {
        return NextResponse.json({ error: 'Book availability could not be verified.' }, { status: 503, headers: corsHeaders });
      }
    }

    // Purpose: build Stripe redirect URLs. Prefer env, fall back to allowed request Origin.
    const frontendOrigin = resolveFrontendOrigin(request);
    if (!frontendOrigin) {
      console.error('[Checkout] Missing valid frontend origin configuration and request Origin not allowed');
      return NextResponse.json({ error: 'Checkout configuration error' }, { status: 500, headers: corsHeaders });
    }

    const response = await withIdempotency(
      idempotencyKey,
      async () => {
        const root_order_id = crypto.randomUUID();
        const display_order_id = `LH-${root_order_id.substring(0, 5).toUpperCase()}`;
        const shippingTier = parsed.shipping_tier as ShippingTier;
        const now = new Date().toISOString();

        // Normalize into a books array (backward-compatible with single-book)
        const bookInputs: Array<{ character_specs: Record<string, unknown>; dedication?: string }> = [];
        if (parsed.books && parsed.books.length > 0) {
          for (const b of parsed.books) {
            bookInputs.push({ character_specs: b.character_specs as Record<string, unknown>, dedication: b.dedication });
          }
        } else if (parsed.character_specs) {
          bookInputs.push({ character_specs: parsed.character_specs as Record<string, unknown>, dedication: parsed.dedication });
        } else {
          throw new Error('Validation failed');
        }

        const isSingleBook = bookInputs.length === 1;
        const resolvedBookId = requestedBookId;
        const resolvedFormatId = requestedFormatId;
        // For single book: use root_order_id directly (backward compat)
        // For multi-book: each book gets root-item-{index}
        const orderIds: string[] = [];

        for (let i = 0; i < bookInputs.length; i++) {
          const { character_specs: rawSpecs, dedication } = bookInputs[i];
          const orderId = isSingleBook
            ? root_order_id
            : buildSiblingOrderId(root_order_id, String(i + 1));
          orderIds.push(orderId);

          const character_specs = {
            ...rawSpecs,
            childName: rawSpecs.childName ?? rawSpecs.name,
            animalGuide: rawSpecs.animalGuide ?? rawSpecs.favoriteAnimal,
            clothingStyle: rawSpecs.clothingStyle ?? inferClothingFromPronouns(rawSpecs.pronouns),
          };

          const character_hash = calculateCharacterHash(character_specs, orderId);
          const preview_hash = calculatePreviewHash(character_specs);
          const childName = character_specs.childName as string;

          const book_specs = {
            title: innerVoicePageCount !== null ? 'Finding Our Inner Voice' : `${childName} and the Adventure Compass`,
            totalPages: innerVoicePageCount ?? 16,
            format: innerVoicePageCount !== null ? resolvedFormatId : '8.5x8.5_softcover',
            bookType: innerVoicePageCount !== null ? 'inner-voice' : 'adventure',
            bookId: resolvedBookId,
            formatId: resolvedFormatId,
            ...(innerVoiceConfigVersion !== null ? { configVersion: innerVoiceConfigVersion } : {}),
          };

          const product_info = {
            ...requestedProductInfo,
            ...book_specs,
            bookId: resolvedBookId,
            formatId: resolvedFormatId,
            ...(!isSingleBook ? { _sibling_order: i > 0, _root_order_id: root_order_id } : {}),
          };

          const orderPayload = {
            orderId,
            display_order_id: isSingleBook ? display_order_id : `${display_order_id}-${i + 1}`,
            platform: 'd2c',
            root_order_id: root_order_id,
            amazon_order_id: null,
            customer_email: parsed.customer_email,
            customer_name: parsed.customer_name ?? parsed.shipping_address.name ?? null,
            shipping_address: parsed.shipping_address,
            shipping_tier: shippingTier,
            character_specs,
            character_hash,
            preview_hash,
            dedication_text: dedication ?? null,
            book_specs,
            product_info,
            status: 'pending_payment',
            execution_status: 'pending_payment',
            next_workflow: null,
            workflow_step: null,
            marketplace_id: 'ATVPDKIKX0DER',
            purchase_date: now,
            created_at: now,
            updated_at: now,
          };

          const { error: insertError } = await supabase.from('orders').insert(orderPayload).select().single();
          if (insertError) {
            console.error(`[Checkout] Order insert failed for book ${i + 1}:`, insertError.message, insertError.code, insertError.details);
            throw new Error(`Failed to create order: ${insertError.code ?? insertError.message}`);
          }
        }

        // Purpose: prefer live Stripe in production when both live and sandbox keys exist.
        const stripeSecretKey = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SANDBOX_SECRET_KEY;
        if (!stripeSecretKey) {
          console.error('[Checkout] STRIPE_SANDBOX_SECRET_KEY or STRIPE_SECRET_KEY not configured');
          throw new Error('Payment configuration error');
        }

        const bookCents = parseInt(process.env.D2C_CHECKOUT_AMOUNT_CENTS ?? '', 10) || DEFAULT_AMOUNT_CENTS;
        const bookCount = bookInputs.length;
        const shippingCents = getShippingAndFulfillmentCents(shippingTier, bookCount);
        const shippingLabel = SHIPPING_LABEL_BY_TIER[shippingTier];

        const stripe = new Stripe(stripeSecretKey, {
          httpClient: Stripe.createFetchHttpClient(),
          maxNetworkRetries: 2,
        });

        // One Stripe line item per book + one for shipping
        const bookLineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = bookInputs.map((b) => {
          const name = (b.character_specs.childName ?? b.character_specs.name ?? 'Child') as string;
          return {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: bookCents,
              product_data: {
                name: bookInputs.length === 1
                  ? 'Little Hero Book \u2014 Personalized Children\'s Book'
                  : `Little Hero Book \u2014 ${name}'s Book`,
                description: `Custom storybook starring ${name} as the hero.`,
              },
            },
          };
        });

        const successUrl = `${frontendOrigin}/create/processing?order_id=${encodeURIComponent(isSingleBook ? root_order_id : root_order_id)}`;
        const cancelUrl = `${frontendOrigin}/create/checkout`;

        let session: Stripe.Checkout.Session;
        try {
          session = await stripe.checkout.sessions.create({
          mode: 'payment',
          line_items: [
            ...bookLineItems,
            {
              quantity: 1,
              price_data: {
                currency: 'usd',
                unit_amount: shippingCents,
                product_data: {
                  name: `Shipping & handling \u2014 ${shippingLabel}`,
                  description: 'Delivery to your address. Includes fulfillment.',
                },
              },
            },
          ],
          success_url: successUrl,
          cancel_url: cancelUrl,
          metadata: isSingleBook
            ? { order_id: root_order_id }
            : { root_order_id, book_count: String(bookInputs.length) },
          customer_email: parsed.customer_email,
          // Stripe calculates and collects sales tax from the customer's address. Enable Stripe Tax in Dashboard.
          automatic_tax: { enabled: true },
        });
        } catch (stripeErr: unknown) {
          const msg = stripeErr instanceof Error ? stripeErr.message : String(stripeErr);
          const code = (stripeErr as { code?: string })?.code;
          console.error('[Checkout] Stripe session create failed:', msg, code);
          throw new Error(code ? `Stripe error: ${code}` : 'Payment setup failed');
        }

        if (!session.url) {
          throw new Error('Stripe did not return checkout session URL');
        }

        return {
          status: 201,
          body: {
            order_id: root_order_id,
            order_ids: orderIds,
            display_order_id,
            book_count: bookInputs.length,
            stripe_checkout_session_url: session.url,
          },
        };
      },
      { ttlHours: 24 }
    );

    return NextResponse.json(response.body, { status: response.status, headers: corsHeaders });
  } catch (err) {
    console.error('[Checkout] Unhandled error:', err);
    // Purpose: return a safe, actionable message (and keep CORS headers) so the frontend doesn't show "Failed to fetch".
    const knownErrors = [
      'Checkout configuration error',
      'Payment configuration error',
      'Stripe did not return checkout session URL',
      'Payment setup failed',
    ];
    const safeMessage =
      err instanceof Error &&
      (knownErrors.includes(err.message) || err.message.startsWith('Failed to create order:') || err.message.startsWith('Stripe error:'))
        ? err.message
        : 'Checkout failed';
    return NextResponse.json({ error: safeMessage }, { status: 500, headers: corsHeaders });
  }
}
