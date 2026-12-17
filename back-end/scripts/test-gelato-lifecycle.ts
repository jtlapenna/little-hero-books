import assert from 'node:assert/strict';
import configFile from '../src/lib/books/configs/book-finding-our-inner-voice/v2.json';
import { GelatoPrintConfigSchema } from '../src/lib/books/types';
import { GelatoProviderOrderSchema, validateGelatoConnectedOrders } from '../src/lib/books/gelato-provider-snapshot';
import { buildGelatoLifecycleResults, gelatoPackagesForItem, gelatoSnapshotDigest, recoverGelatoSubmission, refreshGelatoSubmission, cancelGelatoSubmission } from '../src/lib/books/gelato-lifecycle';
import { canCancelGelatoOrder, gelatoTransitionReason } from '../src/lib/books/gelato-status';
import type { GelatoSubmissionContext } from '../src/lib/books/gelato-submission-store';

const shippingAddress = { firstName: 'Test', lastName: 'Person', country: 'US', addressLine1: '1 Main St', city: 'Seattle', state: 'WA', postCode: '98101', email: 'test@example.com' };
const item = { id: 'provider-item-1', itemReferenceId: 'item-1', productUid: configFile.formats.standard.print.productUid, pageCount: 32, quantity: 1, files: [{ type: 'default', url: 'https://files.example.test/test.pdf' }], fulfillmentStatus: 'in_production' };
const before = GelatoProviderOrderSchema.parse({ id: 'provider-1', orderReferenceId: 'lhb-gelato-1', customerReferenceId: 'root-1', currency: 'USD', orderType: 'order',
  shippingAddress, fulfillmentStatus: 'in_production', updatedAt: '2026-10-11T12:00:00Z', connectedOrderIds: [], items: [item] });
const snapshot = { request: { orderType: 'draft', orderReferenceId: before.orderReferenceId, customerReferenceId: before.customerReferenceId, currency: 'USD', shippingAddress,
  shipmentMethodUid: 'usps_ground_advantage', items: [{ ...item }] }, config: GelatoPrintConfigSchema.parse(configFile.formats.standard.print), shippingTier: 'standard' };
const context = { submission: { id: '11111111-1111-4111-8111-111111111111', provider: 'gelato', request_state: 'submitted', request_snapshot: snapshot,
  order_reference_id: before.orderReferenceId, accepted_root_order_id: before.id },
  providerOrders: [{ provider_order_id: before.id, status: before.fulfillmentStatus, order_type: before.orderType, last_event_at: before.updatedAt,
    snapshot: before, snapshot_digest: gelatoSnapshotDigest(before), action_reason: null }],
  members: [{ submission_id: '11111111-1111-4111-8111-111111111111', item_reference_id: item.itemReferenceId, provider_order_id: before.id,
    provider_item_id: item.id, status: item.fulfillmentStatus, child_order_id: 1 }] } as unknown as GelatoSubmissionContext;
const shipped = GelatoProviderOrderSchema.parse({ ...before, fulfillmentStatus: 'shipped', updatedAt: '2026-10-11T13:00:00Z', items: [{ ...item, fulfillmentStatus: 'shipped' }],
  shipment: { shipmentMethodUid: 'usps_ground_advantage', name: 'USPS', packages: [{ id: 'parcel-1', orderItemIds: [item.id], trackingCode: 'tracking-1', trackingUrl: 'https://tracking.example.test/1' }] } });
assert.equal(buildGelatoLifecycleResults(context, [shipped])[0].items[0].tracking?.[0].packageId, 'parcel-1');
assert.equal(buildGelatoLifecycleResults(context, [{ ...shipped, updatedAt: '2026-10-11T11:00:00Z' }])[0].actionReason, 'older_provider_snapshot');
assert.equal(buildGelatoLifecycleResults(context, [{ ...shipped, updatedAt: before.updatedAt }])[0].actionReason, 'conflicting_provider_snapshot');
assert.equal(buildGelatoLifecycleResults(context, [{ ...shipped, fulfillmentStatus: 'unexpected' }])[0].actionReason, 'unknown_provider_status');
assert.equal(buildGelatoLifecycleResults(context, [before])[0].actionReason, null);
// A label on a printing order is not evidence that the package shipped.
const printing = { ...before, shipment: { shipmentMethodUid: 'usps_ground_advantage', packages: [] } };
const printingContext = { ...context, providerOrders: [{ ...context.providerOrders[0], snapshot: printing,
  snapshot_digest: gelatoSnapshotDigest(printing), action_reason: 'conflicting_provider_snapshot' }] };
const label = { id: 'label-1', orderItemIds: [item.id], trackingCode: '9400000000000000000001',
  trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=9400000000000000000001' };
const labeled = { ...printing, shipment: { ...printing.shipment, packages: [label] } };
const acceptedLabel = buildGelatoLifecycleResults(printingContext, [labeled])[0];
assert.equal(acceptedLabel.accepted, true);
assert.equal(acceptedLabel.actionReason, null);
assert.equal(acceptedLabel.status, 'in_production');
assert.equal(acceptedLabel.items[0].status, 'in_production');
assert.equal(acceptedLabel.items[0].tracking?.[0].trackingNumber, label.trackingCode);
const savedLabel = { ...context, providerOrders: [{ ...context.providerOrders[0], snapshot: labeled,
  snapshot_digest: gelatoSnapshotDigest(labeled) }] };
assert.equal(buildGelatoLifecycleResults(savedLabel, [labeled])[0].actionReason, null);
assert.equal(buildGelatoLifecycleResults(savedLabel, [printing])[0].actionReason, 'conflicting_provider_snapshot');
const relabeled = { ...label, trackingCode: '9400000000000000000002',
  trackingUrl: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=9400000000000000000002' };
assert.equal(buildGelatoLifecycleResults(savedLabel, [{ ...labeled, shipment: { ...printing.shipment,
  packages: [relabeled] } }])[0].actionReason, 'conflicting_provider_snapshot');
for (const changed of [
  { ...labeled, shippingAddress: { ...shippingAddress, city: 'Other' } },
  { ...labeled, items: [{ ...item, quantity: 2 }] },
  { ...labeled, fulfillmentStatus: 'shipped' },
  { ...labeled, shipment: { ...labeled.shipment, shipmentMethodUid: 'usps_priority_mail' } },
  ...[[{ ...label, trackingCode: '' }], [{ ...label, trackingUrl: relabeled.trackingUrl }],
    [{ ...label, trackingUrl: label.trackingUrl.replace('tools.usps.com','usps.com.example.org') }],
    [{ ...label, orderItemIds: ['unknown'] }], [{ ...label, orderItemIds: [] }],
    [label, { ...relabeled, id: 'label-2' }]].map(packages => ({ ...labeled, shipment: { ...printing.shipment, packages } })),
]) {
  assert.equal(buildGelatoLifecycleResults(printingContext, [changed])[0].actionReason, 'conflicting_provider_snapshot');
}
const duplicatePackages = { ...shipped, shipment: { ...shipped.shipment!, packages: [...shipped.shipment!.packages, { ...shipped.shipment!.packages[0], id: 'parcel-2' }] } };
assert.equal(gelatoPackagesForItem(duplicatePackages, item.id, 2).reason, 'package_quantity_allocation_unknown');
assert.equal(gelatoTransitionReason('delivered', 'in_transit', 'order', 'order'), 'terminal_status_conflict');
assert.equal(gelatoTransitionReason('delivered', 'returned', 'order', 'order'), null);
assert.equal(gelatoTransitionReason('canceled', 'in_production', 'draft', 'order'), 'terminal_status_conflict');
assert.equal(gelatoTransitionReason('in_production', 'on_hold', 'order', 'order'), null);
assert.equal(gelatoTransitionReason('on_hold', 'created', 'order', 'order', 'in_production'), 'provider_status_regression');
assert.equal(gelatoTransitionReason('draft', 'draft', 'draft', 'draft'), null);
assert.equal(canCancelGelatoOrder('draft', ['created']), false);
assert.equal(canCancelGelatoOrder('order', ['in_production']), false);
assert.equal(canCancelGelatoOrder('order', ['pending_approval']), true);

const draft = GelatoProviderOrderSchema.parse({ ...before, orderType: 'draft', fulfillmentStatus: 'draft', items: [{ ...item, fulfillmentStatus: 'created' }] });
const converted = GelatoProviderOrderSchema.parse({ ...draft, orderType: 'order', fulfillmentStatus: 'created' });
const draftContext: GelatoSubmissionContext = { ...context,
  providerOrders: [{ ...context.providerOrders[0], status: 'draft', order_type: 'draft', last_event_at: draft.updatedAt, snapshot: draft, snapshot_digest: gelatoSnapshotDigest(draft) }],
  members: [{ ...context.members[0], status: 'created' }] };
const convertedResult = buildGelatoLifecycleResults(draftContext, [converted])[0];
assert.equal(convertedResult.accepted, true, 'Authoritative unchanged-time draft conversion must reconcile');
assert.equal(convertedResult.orderType, 'order');
assert.equal(convertedResult.status, 'created');
assert.equal(convertedResult.actionReason, null);
assert.equal(convertedResult.items[0].orderType, 'order');
const reconciledContext: GelatoSubmissionContext = { ...draftContext,
  providerOrders: [{ ...draftContext.providerOrders[0], status: 'created', order_type: 'order', snapshot: converted, snapshot_digest: gelatoSnapshotDigest(converted) }] };
assert.equal(buildGelatoLifecycleResults(reconciledContext, [converted])[0].accepted, true, 'Identical post-conversion refresh remains idempotent');
assert.equal(buildGelatoLifecycleResults(reconciledContext, [draft])[0].accepted, false, 'Old equal-time draft cannot undo conversion');
for (const conflict of [
  { ...converted, fulfillmentStatus: 'in_production' },
  { ...converted, updatedAt: '2026-10-11T11:00:00Z' },
  { ...converted, items: [{ ...converted.items[0], fulfillmentStatus: 'in_production' }] },
  { ...converted, items: [{ ...converted.items[0], quantity: 2 }] },
  { ...converted, items: [{ ...converted.items[0], processedFileUrl: 'https://files.example.test/changed.pdf' }] },
  { ...converted, shippingAddress: { ...converted.shippingAddress, city: 'Elsewhere' } },
]) assert.equal(buildGelatoLifecycleResults(draftContext, [conflict])[0].accepted, false, 'Unchanged-time conversion cannot accept other changes');

async function main() {
  for (const children of [1, 2]) {
    const items = Array.from({ length: children }, (_, index) => ({ ...draft.items[0], id: `conversion-item-${index + 1}`, itemReferenceId: `conversion-ref-${index + 1}`,
      files: [{ type: 'default', url: `https://files.example.test/child-${index + 1}.pdf` }] }));
    const savedDraft = GelatoProviderOrderSchema.parse({ ...draft, items });
    const acceptedOrder = GelatoProviderOrderSchema.parse({ ...savedDraft, orderType: 'order', fulfillmentStatus: 'created' });
    const cohort: GelatoSubmissionContext = { ...draftContext,
      submission: { ...draftContext.submission, request_snapshot: { ...snapshot, request: { ...snapshot.request, items } } },
      providerOrders: [{ ...draftContext.providerOrders[0], snapshot: savedDraft, snapshot_digest: gelatoSnapshotDigest(savedDraft) }],
      members: items.map((entry, index) => ({ ...draftContext.members[0], child_order_id: index + 1, item_reference_id: entry.itemReferenceId, provider_item_id: entry.id })) };
    let persisted: ReturnType<typeof buildGelatoLifecycleResults> = [];
    const store = { load: async () => cohort, transition: async (name: string, parameters: Record<string, unknown>) => {
      assert.equal(name, 'apply_gelato_provider_snapshots'); persisted = parameters.p_results as typeof persisted; return {};
    } };
    assert.equal((await refreshGelatoSubmission(cohort.submission.id, { store, get: async () => acceptedOrder })).needsAttention, false);
    assert.equal(persisted[0].items.length, children);
    assert(persisted[0].items.every(entry => entry.orderType === 'order' && entry.status === 'created' && entry.actionReason === null));
    const storedOrder = { ...acceptedOrder, items: acceptedOrder.items.map(entry => ({ ...entry, files: [{ type: 'default', url: `https://gelato-api-live.s3.eu-west-1.amazonaws.com/${entry.id}.pdf` }] })) };
    let verifiedFiles = 0;
    assert.equal((await refreshGelatoSubmission(cohort.submission.id, { store, get: async () => storedOrder, verifyStoredFile: async () => { verifiedFiles++; return true; } })).needsAttention, false);
    assert.equal(verifiedFiles, children, 'Conversion still verifies every provider-stored file');
    await assert.rejects(refreshGelatoSubmission(cohort.submission.id, { store: { ...store, transition: async (name: string) => { assert.equal(name, 'hold_gelato_provider_refresh'); return {}; } }, get: async () => storedOrder, verifyStoredFile: async () => false }), /valid provider snapshot/);
  }
  // A draft paid for in the Gelato dashboard can go to print on another USPS service than was requested.
  const otherService = GelatoProviderOrderSchema.parse({ ...converted, fulfillmentStatus: 'in_production', updatedAt: '2026-10-11T12:30:00Z',
    items: [{ ...converted.items[0], fulfillmentStatus: 'in_production' }], shipment: { shipmentMethodUid: 'usps_priority_mail', packages: [] } });
  let applied: ReturnType<typeof buildGelatoLifecycleResults> = [];
  const serviceStore = { load: async () => draftContext, transition: async (name: string, parameters: Record<string, unknown>) => {
    if (name === 'apply_gelato_provider_snapshots') applied = parameters.p_results as typeof applied;
    return {};
  } };
  assert.equal((await refreshGelatoSubmission(draftContext.submission.id, { store: serviceStore, get: async () => otherService })).needsAttention, false);
  assert.deepEqual([applied[0].orderType, applied[0].status, applied[0].actionReason], ['order', 'in_production', null]);
  const expedited = { ...otherService, shipment: { shipmentMethodUid: 'ups_2_day', packages: [] } };
  assert.equal((await refreshGelatoSubmission(draftContext.submission.id, { store: serviceStore, get: async () => expedited })).needsAttention, false);
  assert.equal(applied[0].snapshot.shipment?.shipmentMethodUid, 'ups_2_day');
  assert.throws(() => validateGelatoConnectedOrders([expedited], snapshot.request as Parameters<typeof validateGelatoConnectedOrders>[1]), /request identity/);
  // A paid dashboard conversion can move to either quoted UPS Ground route.
  for (const uid of ['ups_ground_residential', 'ups_ground_commercial']) {
    const ground = { ...otherService, shipment: { shipmentMethodUid: uid, packages: [] } };
    const quote = { version: 1, quoteId: 'q1', requestFingerprint: 'fp1', quotedAt: draft.updatedAt,
      selectedShipmentMethodUid: snapshot.request.shipmentMethodUid, currency: 'USD',
      products: [{ itemReferenceId: item.itemReferenceId, productUid: item.productUid, quantity: 1, price: '12', currency: 'USD' }],
      shippingOptions: [{ shipmentMethodUid: uid, price: '5', initialPrice: null, currency: 'USD', name: null, type: null,
        minDeliveryDate: null, maxDeliveryDate: null, numberOfParcels: 1 }] };
    const submission = { ...draftContext.submission, quote_id: quote.quoteId, quote_request_fingerprint: quote.requestFingerprint,
      request_snapshot: { ...snapshot, monetaryQuote: quote } };
    const refresh = (order: typeof otherService, saved: GelatoSubmissionContext['submission'] = submission) =>
      refreshGelatoSubmission(submission.id, { store: { ...serviceStore, load: async () => ({ ...draftContext, submission: saved }) }, get: async () => order });
    assert.equal((await refresh(ground)).needsAttention, false);
    assert.deepEqual([applied[0].status, applied[0].actionReason, applied[0].snapshot.shipment?.shipmentMethodUid], ['in_production', null, uid]);
    for (const invalid of [draftContext.submission, { ...submission, quote_id: 'unrelated' },
      { ...submission, quote_request_fingerprint: 'wrong' },
      { ...submission, request_snapshot: { ...snapshot, monetaryQuote: { ...quote, shippingOptions: [] } } }]) {
      await assert.rejects(refresh(ground, invalid), /valid provider snapshot/);
    }
    await assert.rejects(refresh({ ...draft, shipment: ground.shipment }), /valid provider snapshot/);
    await assert.rejects(refresh({ ...ground, shippingAddress: { ...ground.shippingAddress, postCode: '00000' } }), /valid provider snapshot/);
    await assert.rejects(refresh({ ...ground, items: [{ ...ground.items[0], files: [{ type: 'default', url: 'https://files.example.test/other.pdf' }] }] }), /valid provider snapshot/);
  }
  for (const refused of [
    { ...draft, shipment: expedited.shipment },
    { ...expedited, shippingAddress: { ...expedited.shippingAddress, postCode: '00000' } },
    { ...expedited, orderReferenceId: 'unrelated' },
    { ...otherService, shipment: { shipmentMethodUid: 'ups_ground', packages: [] } },
    { ...draft, shipment: { shipmentMethodUid: 'usps_priority_mail', packages: [] } },
  ]) await assert.rejects(refreshGelatoSubmission(draftContext.submission.id, { store: serviceStore, get: async () => refused }), /valid provider snapshot/);
  // Submission, release and recovery do not opt in.
  assert.throws(() => validateGelatoConnectedOrders([otherService], snapshot.request as Parameters<typeof validateGelatoConnectedOrders>[1]), /request identity/);

  let persist = 0;
  const store = { load: async () => context, transition: async (name: string) => {
    if (name === 'begin_gelato_reconciliation') return { recover: true, claimToken: '22222222-2222-4222-8222-222222222222' };
    if (name === 'persist_gelato_print_result') persist++;
    return {};
  } };
  const response = await refreshGelatoSubmission(context.submission.id, { store, get: async () => shipped });
  assert.equal(response.refreshed, true);
  const storedCopy = { ...shipped, items: shipped.items.map((item) => ({ ...item, files: [{ type: 'default', url: 'https://gelato-api-live.s3.eu-west-1.amazonaws.com/synthetic.pdf' }] })) };
  let byteChecks = 0;
  assert.equal((await refreshGelatoSubmission(context.submission.id, { store, get: async () => storedCopy, verifyStoredFile: async () => { byteChecks++; return true; } })).refreshed, true);
  assert.equal((await recoverGelatoSubmission(context.submission.id, { store, get: async () => storedCopy, search: async () => [storedCopy.id], verifyStoredFile: async () => true })).recovered, true);
  assert.equal(byteChecks, 1);
  await assert.rejects(refreshGelatoSubmission(context.submission.id, { store, get: async () => storedCopy, verifyStoredFile: async () => false }), /valid provider snapshot/);
  await assert.rejects(recoverGelatoSubmission(context.submission.id, { store, get: async () => storedCopy, search: async () => [storedCopy.id], verifyStoredFile: async () => false }), /held/);

  assert.equal((await recoverGelatoSubmission(context.submission.id, { store, get: async () => before, search: async () => [before.id] })).recovered, true);
  assert.equal(persist, 2, 'recovery persists accepted graph without a create call');
  const rootless = { ...context, submission: { ...context.submission, accepted_root_order_id: null } };
  await assert.rejects(recoverGelatoSubmission(context.submission.id, { store: { ...store, load: async () => rootless }, search: async () => [], get: async () => before }), /held/);
  assert.equal(persist, 2, 'empty search cannot establish a safe retry');
  let canceled = 0;
  await assert.rejects(cancelGelatoSubmission(context.submission.id, { store, cancelEnabled: true, get: async () => before, cancel: async () => { canceled++; } }), /unavailable/);
  assert.equal(canceled, 0);
  for (const timeoutAccepted of [false, true]) {
    const orders = [1, 2, 3].map((id) => GelatoProviderOrderSchema.parse({ ...before, id: `provider-${id}`, fulfillmentStatus: 'created',
      connectedOrderIds: ['provider-1', 'provider-2', 'provider-3'], items: [{ ...item, id: `provider-item-${id}`, itemReferenceId: `item-${id}`, fulfillmentStatus: 'created' }] }));
    const group = { ...context, submission: { ...context.submission, request_snapshot: { ...snapshot, request: { ...snapshot.request, items: orders.flatMap((order) => order.items) } } },
      providerOrders: orders.map((order) => ({ provider_order_id: order.id, status: order.fulfillmentStatus, order_type: 'order', progress_status: 'created',
        last_event_at: order.updatedAt, snapshot: order, snapshot_digest: gelatoSnapshotDigest(order), action_reason: null })),
      members: orders.map((order, index) => ({ ...context.members[0], child_order_id: index + 1, item_reference_id: order.items[0].itemReferenceId,
        provider_item_id: order.items[0].id, provider_order_id: order.id, status: 'created' })) };
    const attempts: string[] = [];
    const result = await cancelGelatoSubmission(group.submission.id, { cancelEnabled: true, get: async (id) => orders.find((order) => order.id === id)!,
      cancel: async (id) => {
        attempts.push(id);
        const order = orders.find((entry) => entry.id === id)!;
        if (id !== 'provider-1' || timeoutAccepted) { order.fulfillmentStatus = 'canceled'; order.items[0].fulfillmentStatus = 'canceled'; order.updatedAt = '2026-10-11T13:00:00Z'; }
        if (id === 'provider-1') throw new Error('Synthetic cancellation timeout');
      }, store: { load: async () => group, transition: async (name, parameters) => {
        if (name === 'apply_gelato_provider_snapshots') {
          for (const entry of parameters.p_results as ReturnType<typeof buildGelatoLifecycleResults>) {
            const stored = group.providerOrders.find((order) => order.provider_order_id === entry.providerOrderId)!;
            Object.assign(stored, { status: entry.status, snapshot: structuredClone(entry.snapshot), snapshot_digest: entry.digest, last_event_at: entry.snapshot.updatedAt, action_reason: entry.actionReason });
            const member = group.members.find((member) => member.provider_order_id === entry.providerOrderId)!;
            member.status = entry.items[0].status!;
          }
        }
        return {};
      } } });
    assert.equal(attempts.length, 3, 'cancel timeout cannot omit later connected orders');
    assert.equal(result.providerOrders.length, 3);
    assert.equal(result.canceled, timeoutAccepted, 'authoritative Get determines final outcome');
    assert.equal(result.needsAttention, !timeoutAccepted);
  }
  console.log('Gelato status, package mapping, recovery and cancel policy checks passed');
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
