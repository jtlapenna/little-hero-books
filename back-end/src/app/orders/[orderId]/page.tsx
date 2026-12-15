'use client';

import { OrderWorkflowDetails } from '@/components/workflow/order-workflow-details';
import { OrderW2ARecovery } from '@/components/workflow/w2a-recovery';
import { UpdatedTestBookCopy } from '@/components/orders/updated-test-book-copy';
import { bookReviewOwnershipIssue } from '@/lib/book-review-ownership';
import { Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Order, ReviewStage } from '@/types/order';
import { StatusBadge } from '@/components/ui/status-badge';
import { DualStatusBadge } from '@/components/ui/dual-status-badge';
import { FlaggedBadge } from '@/components/ui/flagged-badge';
import { ReprintBadge } from '@/components/ui/reprint-badge';
import { formatDate, getInitials } from '@/lib/utils';
import { PreBriaStage } from '@/components/stages/pre-bria-stage';
import { PostBriaStage } from '@/components/stages/post-bria-stage';
import { PostPdfStage } from '@/components/stages/post-pdf-stage';
import { GelatoStage } from '@/components/stages/gelato-stage';
import { LuluStage } from '@/components/stages/lulu-stage';
import { getStageFlaggedCount, getOrderFlagSummary } from '@/lib/review-state';
import { ADMIN_OVERRIDE_LABEL, DisplayStatus, ReviewStageStatus, OrderStatus } from '@/constants/statuses';
import { useState as useStateReact, useEffect as useEffectReact } from 'react';
import { AlertCircle, ArrowLeft, User, Calendar, Package, Flag, RotateCcw, Loader2, Printer, Workflow } from 'lucide-react';
import { getDisplayStatusForOrder, getStageBadgeStatus } from '@/lib/status-display';
import { ManualReviewAlert } from '@/components/ui/manual-review-alert';
import { SiblingGroupPanel } from '@/components/ui/sibling-group-panel';
import { extractApiErrorMessage } from '@/lib/error-handler';
import {
  buildCharacterAssetPrefix,
  buildManifestApiUrl,
  normalizeOrderPrefix,
  resolveOrderPathContext,
} from '@/lib/order-paths';

const correctionReasonLabels: Record<string, string> = {
  name_typo: 'Name typo',
  hairStyle_wrong: 'Hair style wrong',
  hairColor_wrong: 'Hair color wrong',
  skinTone_wrong: 'Skin tone wrong',
  pronouns_wrong: 'Pronouns wrong',
  animalGuide_wrong: 'Animal guide wrong',
  favoriteColor_wrong: 'Favorite color wrong',
  clothingStyle_wrong: 'Clothing style wrong',
  dedication_fix: 'Dedication update',
  hometown_fix: 'Hometown update',
  favoriteFood_fix: 'Favorite food update',
  age_wrong: 'Age incorrect',
  visual_issue: 'Visual issue',
  other: 'Other feedback',
};

function formatReasonLabel(reason?: string | null): string {
  if (!reason) return 'Correction requested';
  return (
    correctionReasonLabels[reason] ||
    reason
      .replace(/_/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (char) => char.toUpperCase())
  );
}

function formatFieldLabel(field: string): string {
  return field
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatCorrectionValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return value.map((item) => String(item)).join(', ');
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (value.includes('@') || /^https?:\/\//i.test(value) || /[A-Z]/.test(value)) {
      return value;
    }
    return value
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }
  return String(value);
}

function humanizeWorkflowStage(value?: string | null): string {
  const normalized = String(value || '').trim().toUpperCase();
  switch (normalized) {
    case '0':
    case 'W0':
      return 'W0 order intake';
    case '2A':
    case 'W2A':
      return 'W2A base character generation';
    case '2B':
    case 'W2B':
      return 'W2B background removal';
    case '3':
    case 'W3':
      return 'W3 book assembly';
    case '4':
    case 'W4':
      return 'W4 print preparation';
    case '4.1':
    case 'W4.1':
      return 'W4.1 grouped print fulfillment';
    default:
      return normalized ? `Workflow ${normalized}` : 'No active workflow';
  }
}

function humanizeMachineValue(value?: string | null): string {
  if (!value) return 'N/A';
  return value
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

async function readJsonResponse<T extends Record<string, unknown> = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  const text = await response.text();
  if (!text.trim()) {
    return {} as T;
  }

  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed as T : {} as T;
  } catch {
    return {
      error: text.trim() || `Server returned invalid JSON (${response.status})`,
    } as unknown as T;
  }
}

function formatElapsedSince(value?: string | null): string {
  if (!value) return 'N/A';
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return 'N/A';
  const elapsedMs = Date.now() - timestamp;
  if (elapsedMs < 0) return 'just now';
  const minutes = Math.floor(elapsedMs / 60000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours} hour${hours === 1 ? '' : 's'}${remainingMinutes ? ` ${remainingMinutes} min` : ''}`;
}

interface FinalApprovalResult {
  previewUrl: string;
  token: string;
  requestedAt?: string;
  tokenCreated?: boolean;
  notification?: {
    attempted: boolean;
    sent: boolean;
    skipped?: boolean;
    reason?: string;
    response?: unknown;
    channel?: 'email' | 'amazon_message';
  };
}

type FinalApprovalApiResponse = {
  previewUrl: string;
  token: string;
  requestedAt?: string;
  tokenCreated?: boolean;
  notification?: FinalApprovalResult['notification'];
  order?: Order & {
    customerApprovalRequestedAt?: string;
  };
} & Record<string, unknown>;

function isPrintWorkflowQueued(order: Order): boolean {
  if (order.isWorkflowTest && !order.printPreparationRequested && !order.printSubmissionId) return false;
  const workflow = order.currentWorkflow || order.nextWorkflow;
  return ['4', '4.1', '4-aggregate'].includes(String(workflow || '')) &&
    ['ready_for_processing', 'processing'].includes(String(order.executionStatus || ''));
}

const stagesByQuery = new Map([
  ['poses', 'preBria'], ['backgrounds', 'postBria'], ['pages', 'postPdf'], ['print-status', 'lulu'],
]);

export default function OrderDetailPage() {
  return <Suspense fallback={<main className="admin-container" role="status">Loading order…</main>}>
    <OrderDetail />
  </Suspense>;
}

function OrderDetail() {
  const params = useParams();
  const router = useRouter();
  const search = useSearchParams();
  const requestedStage = search.get('stage');
  const [order, setOrder] = useState<Order | null>(null);
  const [loading, setLoading] = useState(true);
  const [workflowRefreshWarning, setWorkflowRefreshWarning] = useState<string | null>(null);
  const workflowPollInFlight = useRef<object | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeStage, setActiveStage] = useState<ReviewStage>((stagesByQuery.get(requestedStage ?? '') || 'preBria') as unknown as ReviewStage);
  const [showCharacterRecovery, setShowCharacterRecovery] = useState(false);
  const stageInitialized = useRef(false);
  const lastRequestedStage = useRef<string | null>(null);
  const stageOrderId = useRef<string | null>(null);
  const activeStageTab = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!order || (stageInitialized.current && stageOrderId.current === order.orderId && lastRequestedStage.current === requestedStage)) return;
    const stage = stagesByQuery.get(requestedStage ?? '');
    lastRequestedStage.current = requestedStage;
    stageOrderId.current = order.orderId;
    if (stage) {
      setActiveStage(stage as unknown as ReviewStage);
    } else {
      const { workflowStatus } = getDisplayStatusForOrder(order);
      const nextStage = [DisplayStatus.REVIEW_PAGES, DisplayStatus.PROOF_READY, DisplayStatus.AWAITING_CUSTOMER, DisplayStatus.NEEDS_REVISION, DisplayStatus.READY_TO_PRINT].includes(workflowStatus)
        ? 'postPdf'
        : workflowStatus === DisplayStatus.REVIEW_BACKGROUNDS ? 'postBria'
          : order.printSubmissionId || order.gelatoOrderId || order.luluJobId ? 'lulu' : 'preBria';
      setActiveStage(nextStage as unknown as ReviewStage);
    }
    stageInitialized.current = true;
  }, [order, requestedStage]);
  function chooseStage(stage: ReviewStage) {
    setActiveStage(stage);
    const queryStage = [...stagesByQuery].find(([, value]) => value === String(stage))?.[0];
    if (queryStage) {
      const url = new URL(window.location.href);
      url.searchParams.set('stage', queryStage);
      window.history.replaceState(null, '', url);
    }
    requestAnimationFrame(() => activeStageTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
  const [flagCounts, setFlagCounts] = useStateReact({ preBria: 0, postBria: 0, postPdf: 0 });
  const [finalApprovalError, setFinalApprovalError] = useState<string | null>(null);
  const [finalApprovalLoading, setFinalApprovalLoading] = useState(false);
  const finalApprovalRequest = useRef(false);
  type Delivery = { orderId: string; token: string; notification: FinalApprovalResult['notification'] };
  const acceptedDeliveries = useRef(new Map<string, Delivery>());
  const [previewDelivery, setPreviewDelivery] = useState<Delivery | null>(null);
  const [approvalRefreshRequired, setApprovalRefreshRequired] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [manualPrintLoading, setManualPrintLoading] = useState(false);
  const [printActionPending, setPrintActionPending] = useState(false);
  const [printOutcomeOrderId, setPrintOutcomeOrderId] = useState<string | null>(null);
  const [printFeedback, setPrintFeedback] = useState<{ kind: 'status' | 'error'; message: string } | null>(null);
  const [printRefreshWarning, setPrintRefreshWarning] = useState<string | null>(null);
  const printOutcomeOrderRef = useRef<string | null>(null);
  const currentRouteOrderRef = useRef(params.orderId as string);
  currentRouteOrderRef.current = params.orderId as string;
  const orderReadSequenceRef = useRef(0);
  const detailActiveRef = useRef(false);
  const [creatingManifest, setCreatingManifest] = useState(false);
  const [creating2aManifest, setCreating2aManifest] = useState(false);
  const [creating2bManifest, setCreating2bManifest] = useState(false);
  const [resettingOrder, setResettingOrder] = useState(false);
  const [checkingBackgrounds,setCheckingBackgrounds] = useState(false);
  const [backgroundMessage,setBackgroundMessage] = useState<string | null>(null);
  const [retryingAssembly, setRetryingAssembly] = useState(false);
  const [assemblyRetryError, setAssemblyRetryError] = useState<string | null>(null);
  const [assemblyRetryNotice, setAssemblyRetryNotice] = useState<string | null>(null);
  const [normalizingShipping, setNormalizingShipping] = useState(false);
  const [editingSpecs, setEditingSpecs] = useState(false);
  const [specsForm, setSpecsForm] = useState<Record<string, string>>({});
  const [savingSpecs, setSavingSpecs] = useState(false);
  const printRequestInProgressRef = useRef(false);
  const rawResetToggle = process.env.NEXT_PUBLIC_ENABLE_ORDER_RESET;
  const enableResetButton =
    rawResetToggle === undefined
      ? true
      : !['false', '0', 'off'].includes(String(rawResetToggle).toLowerCase());
  const manifestOrderPrefix = order
    ? normalizeOrderPrefix(
        order.bookContext?.orderPrefix ?? order.assetPrefix,
        order.orderId,
        order.bookContext?.bookId ?? order.project,
      )
    : null;
  const detailOrderPathContext = order
    ? resolveOrderPathContext(order.orderId, {
        bookId: order.bookContext?.bookId ?? order.project ?? null,
        orderPrefix: order.bookContext?.orderPrefix ?? order.assetPrefix ?? null,
        pathLikes: [
          order.manifest2aUrl,
          order.manifest2bUrl,
          order.manifest3Url,
          order.finalBookUrl,
          order.finalCoverUrl,
        ],
      })
    : null;

  // Fetch order data from API
  const fetchOrder = useCallback(async (orderId: string, background = false) => {
    if (!detailActiveRef.current || currentRouteOrderRef.current !== orderId) return undefined;
    const sequence = ++orderReadSequenceRef.current;
    const isCurrentRead = () => detailActiveRef.current && currentRouteOrderRef.current === orderId && orderReadSequenceRef.current === sequence;
    try {
      // Add cache-busting to ensure we get fresh data after manifest deletions
      const response = await fetch(`/api/orders/${orderId}?t=${Date.now()}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(20000),
        headers: {
          'Cache-Control': 'no-cache'
        }
      });
      // Read response body once - can't read it twice in Cloudflare Workers
      const responseText = await response.text();
      let data: any;
      try {
        data = responseText ? JSON.parse(responseText) : {};
      } catch {
        data = { raw: responseText };
      }

      if (!isCurrentRead()) return undefined;
      if (!response.ok) {
        let errorMessage = 'Failed to fetch order';
        try {
          const errorJson = typeof data === 'object' ? data : JSON.parse(responseText);
          errorMessage = extractApiErrorMessage(errorJson, errorMessage);
        } catch {
          errorMessage = responseText || errorMessage;
        }
        console.error(`[OrderDetailPage] API error (${response.status}):`, errorMessage);
        throw new Error(errorMessage);
      }
      setWorkflowRefreshWarning(null);
      setOrder(data);
      const accepted = acceptedDeliveries.current.get(data.orderId);
      const token = data.customerPreview?.token;
      const deliveryUnverified = Boolean(accepted && !token && (!data.customerApprovalStatus || data.customerApprovalStatus === 'pending'));
      const samePreview = accepted && accepted.token === token ? accepted : null;
      if (accepted && !deliveryUnverified && !samePreview) acceptedDeliveries.current.delete(data.orderId);
      setPreviewDelivery(samePreview);
      setApprovalRefreshRequired((target) => deliveryUnverified ? orderId : target === orderId ? null : target);
      setLoadError(null);
      setPrintRefreshWarning(null);

      // Initialize flagCounts from order.flags if available (for immediate UI update)
      if (data.flags) {
        setFlagCounts({
          preBria: data.flags.preBria || 0,
          postBria: data.flags.postBria || 0,
          postPdf: data.flags.postPdf || 0,
        });
      }

      setLoading(false);
      return data;
    } catch (error) {
      if (!isCurrentRead()) return undefined;
      console.error('Error fetching order:', error);
      if (background) { setWorkflowRefreshWarning('Could not refresh workflow status. Showing the last verified state.'); return null; }
      setOrder(null);
      setLoadError(
        error instanceof Error && error.message
          ? `Unable to load real order data. ${error.message}`
          : 'Unable to load real order data. Please refresh or check the backend/API.',
      );
      setLoading(false);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!order || !['processing', 'ready_for_processing', 'pending_w0', 'queued'].includes(order.executionStatus || '')) return;
    const orderId = order.orderId;
    let active = true;
    const pollOwner = {};
    const interval = window.setInterval(async () => {
      if (!active || workflowPollInFlight.current === pollOwner || printRequestInProgressRef.current) return;
      workflowPollInFlight.current = pollOwner;
      try { await fetchOrder(orderId, true); } finally { if (workflowPollInFlight.current === pollOwner) workflowPollInFlight.current = null; }
    }, 15000);
    return () => { active = false; if (workflowPollInFlight.current === pollOwner) workflowPollInFlight.current = null; window.clearInterval(interval); };
  }, [order?.orderId, order?.executionStatus, fetchOrder]);

  // Callback to update order state and sync flagCounts
  const handleOrderUpdate = useCallback((updates: Partial<Order>) => {
    setOrder(prev => {
      if (!prev) return prev;

      // Merge updates properly, especially for reviewStages
      // Create new object references to ensure React detects changes
      const updatedReviewStages = updates.reviewStages
        ? {
            ...prev.reviewStages,
            ...updates.reviewStages,
          }
        : prev.reviewStages;

      const updatedOrder: Order = {
        ...prev,
        ...(updates.flags && { flags: updates.flags }),
        reviewStages: updatedReviewStages,
      };

      // Sync flagCounts state with order.flags for immediate UI update
      if (updates.flags) {
        const newFlagCounts = {
          preBria: updates.flags.preBria || 0,
          postBria: updates.flags.postBria || 0,
          postPdf: updates.flags.postPdf || 0,
        };
        setFlagCounts(newFlagCounts);
      }

      return updatedOrder;
    });
  }, []);

  useEffect(() => {
    const orderId = params.orderId as string;
    detailActiveRef.current = true;
    if (orderId) {
      setLoading(true);
      setShowCharacterRecovery(false);
      setAssemblyRetryError(null);
      setAssemblyRetryNotice(null);
      setCheckingBackgrounds(false); setBackgroundMessage(null);
      setRetryingAssembly(false);
      setOrder(null);
      setWorkflowRefreshWarning(null);
      setPrintFeedback(null);
      setPrintRefreshWarning(null);
      setPrintOutcomeOrderId(null);
      printOutcomeOrderRef.current = null;
      setFinalApprovalError(null);
      setFinalApprovalLoading(false);
      setLoadError(null);
      fetchOrder(orderId);
    }
    return () => {
      detailActiveRef.current = false;
      orderReadSequenceRef.current += 1;
    };
  }, [params.orderId, fetchOrder]);

  // Refresh handler for PostBriaStage
  const handleRefreshOrder = async () => {
    const orderId = params.orderId as string;
    if (orderId) {
      await fetchOrder(orderId);
    }
  };

  const handleSendToPrint = useCallback(
    async (
      source: 'manual-admin' | 'post-pdf-stage' | 'customer-approval',
      reprint?: { reprint_reason?: string; reprint_note?: string }
    ) => {
      if (!order) {
        throw new Error('Order is not loaded');
      }
      if (!detailActiveRef.current || currentRouteOrderRef.current !== order.orderId || printRequestInProgressRef.current ||
          printOutcomeOrderRef.current === order.orderId || isPrintWorkflowQueued(order)) {
        throw new DOMException('Print request is already pending or accepted.', 'AbortError');
      }
      if (order.printProvider === 'gelato' && order.printSubmissionId) throw new Error('Inspect the existing Gelato submission before creating another draft');

      const isDelivered = String(order.lifecycle_status || '').toLowerCase() === 'recently_delivered';
      const members = order.siblingOrders ?? [];
      if (!isDelivered && (!members.length || order.totalSiblings !== members.length ||
          !members.some(member => member.orderId === order.orderId) ||
          new Set(members.map(member => member.orderId)).size !== members.length)) {
        throw new Error('Order group could not be verified. Reload the order before sending it to print.');
      }
      const siblingCount = members.length;
      const groupedSiblingPrint = !isDelivered && siblingCount > 1;
      const override = !order.isWorkflowTest && order.customerApprovalStatus === 'pending';
      if (override && (groupedSiblingPrint || source !== 'manual-admin' || !order.printOverrideVersion)) {
        throw new Error('Review the current proof in Print Status. A group requires approval for each book.');
      }
      const confirmed = order.isWorkflowTest || window.confirm(
        (override ? ADMIN_OVERRIDE_LABEL + '\n\nThe buyer has not approved this proof. This will record your decision, close the proof to changes and stop approval reminders.\n\n' : '') + (
        order.printProvider === 'gelato'
          ? groupedSiblingPrint
            ? `Create held Gelato drafts for all ${siblingCount} books? Printing will not start.`
            : 'Create a held Gelato draft for review? Printing will not start.'
          : groupedSiblingPrint
            ? `Send all ${siblingCount} books to print now? This will queue the full group together and further changes may not be possible.`
            : 'Send this order to print now? This will start production and further changes may not be possible.')
      );
      if (!confirmed) throw new DOMException('Print request canceled.', 'AbortError');


      const actionOrderId = order.orderId;
      const expectedOrderIds = isDelivered ? [actionOrderId] : members.map(member => member.orderId);
      const isCurrentOrder = () => detailActiveRef.current && currentRouteOrderRef.current === actionOrderId;
      printRequestInProgressRef.current = true;
      setPrintActionPending(true);
      setPrintFeedback(null);
      setPrintRefreshWarning(null);
      let responseReceived = false;
      try {
        const response = await fetch(`/api/orders/${actionOrderId}/print`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source, ...(reprint || {}), expected_order_ids: expectedOrderIds,
            ...(override ? { override_version: order.printOverrideVersion } : {}) }),
        });
        responseReceived = true;
        const result = await response.json().catch(() => null);
        if (!response.ok) {
          const message = extractApiErrorMessage(result, `Failed to trigger print workflow: ${response.status} ${response.statusText}`);
          if (response.status >= 500) {
            printOutcomeOrderRef.current = actionOrderId;
            if (isCurrentOrder()) setPrintOutcomeOrderId(actionOrderId);
          }
          if (isCurrentOrder()) {
            const refreshed = (response.status === 400 || response.status === 409 || response.status >= 500)
              ? await fetchOrder(actionOrderId) : undefined;
            if (isCurrentOrder()) {
              setPrintRefreshWarning(refreshed === null ? 'Order status could not be refreshed. Retry refreshing this order.' : null);
              setPrintFeedback({
                kind: 'error',
                message: response.status >= 500
                  ? `${message} The print outcome is unknown. Review Print Status before sending again.`
                  : message,
              });
            }
          }
          if (!isCurrentOrder()) throw new DOMException('Order changed during print request.', 'AbortError');
          throw new Error(response.status >= 500 ? 'The print outcome is unknown. Review Print Status before sending again.' : message);
        }
        const queuedIds = result?.queuedOrderIds;
        const verifiedResponse = result && typeof result === 'object' && !Array.isArray(result) && result.success === true &&
          typeof result.message === 'string' && result.message.trim().length > 0 && result.orderId === actionOrderId &&
          result.next_workflow === '4' && result.execution_status === 'ready_for_processing' &&
          Array.isArray(queuedIds) && queuedIds.length === expectedOrderIds.length &&
          queuedIds.every((id: unknown) => typeof id === 'string' && expectedOrderIds.includes(id)) &&
          new Set(queuedIds).size === expectedOrderIds.length;
        if (!verifiedResponse) {
          printOutcomeOrderRef.current = actionOrderId;
          if (isCurrentOrder()) {
            setPrintOutcomeOrderId(actionOrderId);
            await fetchOrder(actionOrderId);
            if (isCurrentOrder()) setPrintFeedback({ kind: 'error', message: 'Print response could not be verified. Review Print Status before sending again.' });
          }
          if (!isCurrentOrder()) throw new DOMException('Order changed during print request.', 'AbortError');
          throw new Error('Print response could not be verified. Review Print Status before sending again.');
        }
        printOutcomeOrderRef.current = actionOrderId;
        if (isCurrentOrder()) setPrintOutcomeOrderId(actionOrderId);
        const refreshed = isCurrentOrder() ? await fetchOrder(actionOrderId) : undefined;
        if (!isCurrentOrder()) throw new DOMException('Order changed during print request.', 'AbortError');
        const message = typeof result?.message === 'string' && result.message ? result.message : 'Print request returned success.';
        setPrintFeedback({ kind: 'status', message });
        setPrintRefreshWarning(refreshed === null ? 'Order status could not be refreshed. Retry refreshing this order.' : null);
        return result;
      } catch (error) {
        if (!responseReceived) {
          printOutcomeOrderRef.current = actionOrderId;
          if (isCurrentOrder()) {
            setPrintOutcomeOrderId(actionOrderId);
            await fetchOrder(actionOrderId);
            if (isCurrentOrder()) setPrintFeedback({ kind: 'error', message: 'The print outcome is unknown. Review Print Status before sending again.' });
          }
          if (!isCurrentOrder()) throw new DOMException('Order changed during print request.', 'AbortError');
          throw new Error('The print outcome is unknown. Review Print Status before sending again.');
        }
        throw error;
      } finally {
        printRequestInProgressRef.current = false;
        setPrintActionPending(false);
      }
    },
    [order, fetchOrder]
  );

  // Handler for refreshing Lulu status
  const handleRefreshLuluStatus = useCallback(async () => {
    if (!order?.orderId) {
      throw new Error('Order is not loaded');
    }

    const response = await fetch(`/api/admin/orders/${order.orderId}/refresh-lulu-status`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      throw new Error(extractApiErrorMessage(errorBody, `Failed to refresh Lulu status: ${response.status} ${response.statusText}`));
    }

    const result = await response.json().catch(() => null);
    return result;
  }, [order]);

  // Handler for canceling Lulu order
  const handleCancelLuluOrder = useCallback(async () => {
    if (!order?.orderId) {
      throw new Error('Order is not loaded');
    }

    const response = await fetch(`/api/admin/orders/${order.orderId}/cancel-lulu-order`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      }
    });

    if (!response.ok) {
      const errorBody = await response.json().catch(() => null);
      throw new Error(extractApiErrorMessage(errorBody, `Failed to cancel Lulu order: ${response.status} ${response.statusText}`));
    }

    const result = await response.json().catch(() => null);
    return result;
  }, [order]);

  // Update flag counts when orderId changes (not when order object changes)
  // Calculate directly from manifests (source of truth) rather than Supabase
  useEffectReact(() => {
    const orderId = params.orderId as string;
    if (!orderId || !manifestOrderPrefix) return;

      const updateFlagCounts = async () => {
        try {
          let preBria = 0;
          let postBria = 0;
          let postPdf = 0;

          // Load 2a manifest for preBria flags
          try {
            const manifest2aUrl = buildManifestApiUrl(manifestOrderPrefix, '2a', Date.now());
            const res2a = await fetch(manifest2aUrl, { cache: 'no-store' });
            if (res2a.ok) {
              const manifest2a = await res2a.json();
              const entries2a = manifest2a?.entries || [];
              preBria = entries2a.filter((e: any) => e.isFlagged || e.needsReview).length;
            }
          } catch (err) {
          // Silently handle - 404 is expected
          }

          // Load 2b manifest for postBria flags (fallback to 2a if 2b doesn't exist)
          try {
            let manifest2bUrl = buildManifestApiUrl(manifestOrderPrefix, '2b', Date.now());
            let res2b = await fetch(manifest2bUrl, { cache: 'no-store' });
            if (!res2b.ok && res2b.status === 404) {
              manifest2bUrl = buildManifestApiUrl(manifestOrderPrefix, '2a', Date.now());
              res2b = await fetch(manifest2bUrl, { cache: 'no-store' });
            }
            if (res2b.ok) {
              const manifest2b = await res2b.json();
              const entries2b = manifest2b?.entries || [];
              postBria = entries2b.filter((e: any) => e.isFlagged || e.needsReview).length;
            }
          } catch (err) {
          // Silently handle - 404 is expected
          }

          // Load 3 manifest for postPdf flags
          try {
            const manifest3Url = buildManifestApiUrl(manifestOrderPrefix, '3', Date.now());
            const res3 = await fetch(manifest3Url, { cache: 'no-store' });
            if (res3.ok) {
              const manifest3 = await res3.json();
              const pagesMetadata = manifest3?.pngGeneration?.pagesMetadata || manifest3?.manifest?.pngGeneration?.pagesMetadata || {};
              postPdf = Object.values(pagesMetadata).filter((meta: any) => meta.isFlagged || meta.needsReview).length;
            }
          } catch (err) {
          // Silently handle - 404 is expected
          }

          setFlagCounts({ preBria, postBria, postPdf });
        } catch (error) {
        // Silently handle errors
        }
      };

    // Initial update
      updateFlagCounts();

      // Set up interval to check for flag count changes (polling for updates)
    // Only poll every 10 seconds to reduce load
    const interval = setInterval(updateFlagCounts, 10000);
      return () => clearInterval(interval);
  }, [params.orderId, manifestOrderPrefix]); // Only depend on order identity/root, not the entire order object

  const printActionDisabled = printActionPending || printOutcomeOrderId === order?.orderId || Boolean(order && isPrintWorkflowQueued(order));
  const printFeedbackBanner = printFeedback ? (
    <div role={printFeedback.kind === 'error' ? 'alert' : 'status'} className="mb-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-gray-900">
      <p>{printFeedback.message}</p>
      {printRefreshWarning && <p>{printRefreshWarning}</p>}
      {order && printOutcomeOrderId === order.orderId && (
        <button type="button" onClick={() => chooseStage('lulu' as unknown as ReviewStage)} className="mt-2 rounded border border-blue-300 bg-white px-3 py-2 text-blue-700">
          View Print Status
        </button>
      )}
    </div>
  ) : null;

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto"></div>
          <p className="mt-4 text-gray-600">Loading order...</p>
        </div>
      </div>
    );
  }

  if (loadError || !order) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="w-full max-w-xl rounded-xl border border-red-200 bg-white p-8 shadow-sm">
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 h-6 w-6 text-red-600" />
            <div className="flex-1">
              <h1 className="text-2xl font-bold text-gray-900">Unable to load order</h1>
              <p className="mt-2 text-sm text-gray-700">
                {loadError ?? 'Unable to load real order data. Please refresh or check the backend/API.'}
              </p>
              {printFeedbackBanner}
              <div className="mt-6 flex gap-3">
                <button
                  onClick={handleRefreshOrder}
                  className="inline-flex items-center rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
                >
                  <RotateCcw className="mr-2 h-4 w-4" />
                  Retry
                </button>
                <button
                  onClick={() => router.push('/orders')}
                  className="inline-flex items-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                >
                  <ArrowLeft className="mr-2 h-4 w-4" />
                  Back to Orders
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!order) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-900 mb-4">Order Not Found</h1>
          <p className="text-gray-600 mb-8">The order you're looking for doesn't exist.</p>
          <button
            onClick={() => router.push('/orders')}
            className="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700"
          >
            Back to Orders
          </button>
        </div>
      </div>
    );
  }

  const stages: { key: ReviewStage; label: string; description: string; stageKey: 'preBria' | 'postBria' | 'postPdf' | 'lulu' }[] = [
    {
      key: 'preBria' as unknown as ReviewStage,
      label: 'Review Poses',
      description: 'Generated character + poses before background removal',
      stageKey: 'preBria'
    },
    {
      key: 'postBria' as unknown as ReviewStage,
      label: 'Review Backgrounds',
      description: 'Background-removed images from Bria.ai',
      stageKey: 'postBria'
    },
    {
      key: 'postPdf' as unknown as ReviewStage,
      label: 'Review Pages',
      description: 'Final compiled PDF ready for production',
      stageKey: 'postPdf'
    },
    {
      key: 'lulu' as unknown as ReviewStage,
      label: 'Print Status',
      description: 'Print provider status and tracking',
      stageKey: 'lulu'
    }
  ];

  // Early return if order is not loaded yet
  if (!order) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin mx-auto text-gray-400 mb-4" />
          <p className="text-gray-600">Loading order...</p>
        </div>
      </div>
    );
  }

  const activeStageKey = activeStage as unknown as keyof typeof order.reviewStages;
  const lifecycleStatus = getDisplayStatusForOrder(order);
  const activeStageDefinition = stages.find(
    (stage) => stage.key === activeStage
  );
  const activeStageDisplayStatus = getStageBadgeStatus(
    order.reviewStages[activeStageKey]?.status,
    activeStageDefinition?.stageKey
  );
  const latestCorrection = order.latestCustomerCorrection || null;
  const correctionSubmittedAt =
    latestCorrection?.submittedAt && latestCorrection.submittedAt.length > 0
      ? formatDate(latestCorrection.submittedAt)
      : null;
  const correctionPanel = latestCorrection && (
    <div className="mb-6 rounded-lg [overflow-wrap:anywhere] border border-orange-200 bg-orange-50 p-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-sm font-semibold text-orange-900">
            Correction Requested: {formatReasonLabel(latestCorrection.reason)}
          </p>
          <p className="mt-1 whitespace-nowrap text-xs text-orange-800">
            {correctionSubmittedAt ? correctionSubmittedAt : 'Awaiting admin review'}
          </p>
          {(latestCorrection.name || latestCorrection.email) && (
            <p className="text-xs text-orange-700 mt-1">
              {latestCorrection.name && <span>{latestCorrection.name}</span>}
              {latestCorrection.name && latestCorrection.email && (
                <span className="mx-1">•</span>
              )}
              {latestCorrection.email && <span>{latestCorrection.email}</span>}
            </p>
          )}
        </div>
        {(latestCorrection.revisionCount ?? null) !== null &&
          (latestCorrection.revisionCount ?? 0) > 1 && (
          <span className="inline-flex items-center rounded-full border border-orange-200 bg-white px-2 py-0.5 text-xs font-semibold text-orange-700">
            Revision {latestCorrection.revisionCount}
          </span>
        )}
      </div>
      {latestCorrection.message && (
        <p className="mt-3 text-sm text-orange-900 whitespace-pre-wrap">
          {latestCorrection.message}
        </p>
      )}
      {latestCorrection.payload &&
        Object.keys(latestCorrection.payload).length > 0 && (
          <div className="mt-3 text-xs text-orange-900">
            {!latestCorrection.message && (
              <p className="text-sm text-orange-900 font-semibold mb-2">
                Requested Updates
              </p>
            )}
            <dl className="space-y-1">
              {Object.entries(latestCorrection.payload).map(([key, value]) => (
                <div key={key} className="flex flex-wrap gap-1">
                  <dt className="font-semibold">{formatFieldLabel(key)}:</dt>
                  <dd>{formatCorrectionValue(value)}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
    </div>
  );
  const isWorkflowProcessing =
    order.executionStatus === 'processing' || Boolean(order.currentWorkflow && order.startedAt);
  const isWorkflowQueued =
    !isWorkflowProcessing &&
    !(order.isWorkflowTest && !order.printPreparationRequested && order.nextWorkflow === '4') &&
    (order.executionStatus === 'ready_for_processing' || order.status === 'queued_for_processing');
  const assemblyActive = order.currentWorkflow === '3' && order.executionStatus === 'processing';
  const stoppedWorkflow = order.errorType === 'w3_stopped_pending' || order.errorType === 'w2b_stopped_pending';
  const assemblyFailed = order.errorType === 'w3_assembly_failed' && order.executionStatus === 'error_requires_manual_review';
  const canShowRecoveryReset = enableResetButton && !assemblyFailed && !assemblyActive && !order.errorType?.startsWith('w2a_') && (
    order.executionStatus === 'error' ||
    order.executionStatus === 'error_requires_manual_review' ||
    (order.executionStatus === 'processing' && order.currentWorkflow)
  );
  // Unmount during a rebuild even if W3 will publish to the same manifest URL.
  const waitingForAssembly = retryingAssembly || (order.nextWorkflow === '3' && isWorkflowQueued) || assemblyActive;
  const canCheckAssembly = assemblyActive && Boolean(order.updatedAt && order.startedAt) && !bookReviewOwnershipIssue(order, true);
  const resumeBackgrounds = async () => {
    if (checkingBackgrounds || !order.updatedAt || !order.startedAt ||
        !confirm('Check the stopped run, reuse the original Bria request and process only unfinished backgrounds?')) return;
    const routeId = String(params.orderId);
    const isCurrent = () => detailActiveRef.current && currentRouteOrderRef.current === routeId;
    setCheckingBackgrounds(true);
    setBackgroundMessage(null);
    try {
      const response = await fetch('/api/admin/orders/' + encodeURIComponent(order.orderId) + '/regenerate-2b', {
        method:'PATCH',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({updatedAt:order.updatedAt,startedAt:order.startedAt}),
      });
      const body = await readJsonResponse(response);
      if (!response.ok || body.success !== true) throw Error(extractApiErrorMessage(body,'Could not confirm recovery.'));
      if (isCurrent()) setBackgroundMessage(body.claimed ? 'Background removal resumed with saved poses.' :
        'Resume queued. Refresh and check W1.1 before running the router. Keep the saved poses.');
    } catch (e) {
      if (isCurrent()) setBackgroundMessage(e instanceof Error ? e.message : 'Refresh to check the order.');
    } finally {
      if (isCurrent()) {
        await fetchOrder(routeId);
        if (isCurrent()) setCheckingBackgrounds(false);
      }
    }
  };
  const retryAssembly = async (recoverOnly: boolean) => {
    const confirmation = recoverOnly ? 'Check this run and retry book assembly with the existing poses and backgrounds if it has stopped?' :
      'Rebuild book assembly using the existing poses and backgrounds? This returns the assembled book to review.';
    if (retryingAssembly || (recoverOnly && !order.updatedAt) || !confirm(confirmation)) return;
    const routeId = String(params.orderId);
    const isCurrent = () => detailActiveRef.current && currentRouteOrderRef.current === routeId;
    setRetryingAssembly(true);
    setAssemblyRetryError(null);
    setAssemblyRetryNotice(null);
    try {
      const response = await fetch('/api/admin/orders/' + encodeURIComponent(order.orderId) + '/regenerate-3', { method: recoverOnly ? 'PATCH' : 'POST', ...(recoverOnly ? {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recovery: { updatedAt: order.updatedAt, startedAt: order.startedAt } }),
      } : {}) });
      const result = await readJsonResponse(response);
      if (!response.ok || result.success !== true) {
        const message = extractApiErrorMessage(result, 'Could not confirm that assembly was queued.');
        throw new Error(message.replace(/Inspect Workflow before retrying\.?/g, 'Check Workflow details before retrying.'));
      }
      if (isCurrent()) setAssemblyRetryNotice('Assembly retry queued with the existing images.');
    } catch (error) {
      if (isCurrent()) setAssemblyRetryError(error instanceof Error ? error.message : 'Could not confirm that assembly was queued.');
    } finally {
      if (isCurrent()) {
        await fetchOrder(routeId);
        if (isCurrent()) setRetryingAssembly(false);
      }
    }
  };

  const handleStageApprove = async (stage: ReviewStage, explicitStatus?: 'approved' | 'pending') => {
    if (!order) return;

    try {
      const stageKey = stage as unknown as keyof typeof order.reviewStages;
      const currentStatus = order.reviewStages[stageKey]?.status || 'pending';
      const nextStatus = explicitStatus || (currentStatus === 'approved' ? 'pending' : 'approved');

      // Check for flags before approving (client-side validation)
      if (nextStatus === 'approved') {
        const stageFlagCount = flagCounts[stageKey as 'preBria' | 'postBria' | 'postPdf'] || 0;
        if (stageFlagCount > 0) {
          alert(`Cannot approve stage: ${stageFlagCount} flagged item${stageFlagCount !== 1 ? 's' : ''} must be resolved first.`);
          return;
        }
      }

      const response = await fetch(`/api/orders/${order.orderId}/approve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          stage,
          status: nextStatus,
          bookId: order.bookContext?.bookId ?? order.project,
          orderPrefix: manifestOrderPrefix,
        }),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        let errorData;
        try {
          errorData = JSON.parse(errorText);
        } catch {
          errorData = { error: errorText || 'Failed to update stage' };
        }
        console.error('[handleStageApprove] API error response:', {
          status: response.status,
          statusText: response.statusText,
          error: errorData
        });

        // Handle both error formats: { error: string } or { error: { type, message } }
        let errorMessage = 'Failed to update stage';
        if (typeof errorData?.error === 'string') {
          errorMessage = errorData.error;
        } else if (errorData?.error?.message) {
          errorMessage = errorData.error.message;
        } else if (errorData?.message) {
          errorMessage = errorData.message;
        }

        throw new Error(errorMessage || `Failed to update stage (${response.status})`);
      }

      const result = await response.json();
      // Update the order with the approval result immediately (no delay, no refetch)
      if (result?.reviewStages || result?.flags) {
      setOrder(prev => {
        if (!prev) return prev;

          // Create new object references to ensure React detects changes
          const updatedReviewStages = result.reviewStages
            ? {
                ...prev.reviewStages,
                ...result.reviewStages,
              }
            : prev.reviewStages;

          const updatedOrder: Order = {
          ...prev,
            reviewStages: updatedReviewStages,
            ...(result.flags && { flags: result.flags }),
          };

          // Sync flagCounts state with order.flags for immediate UI update
          if (result.flags) {
            const newFlagCounts = {
              preBria: result.flags.preBria || 0,
              postBria: result.flags.postBria || 0,
              postPdf: result.flags.postPdf || 0,
            };
            setFlagCounts(newFlagCounts);
          }

          return updatedOrder;
      });
      }

    } catch (error) {
      console.error('Error approving stage:', error);
      // You could add a toast notification here to show the error
      alert((error as Error)?.message || 'Failed to update stage. Please try again.');
    }
  };

  const handleManualSendToPrint = async () => {
    if (!order) return;

    // Prevent duplicate requests
    if (printRequestInProgressRef.current) {
      console.warn('[SendToPrint] Request already in progress, ignoring duplicate call');
      return;
    }

    try {
      setManualPrintLoading(true);
      const isReprint = String(order.lifecycle_status || '').toLowerCase() === 'recently_delivered';
      let reprint_reason: string | undefined;
      let reprint_note: string | undefined;
      if (isReprint) {
        const reason = window.prompt('Optional reprint reason (blank for default):')?.trim();
        if (reason) reprint_reason = reason;
        const note = window.prompt('Optional reprint note (internal):')?.trim();
        if (note) reprint_note = note;
      }
      const result = await handleSendToPrint('manual-admin', { reprint_reason, reprint_note });
      alert(
        result?.message ||
          'Order queued for print. It will be processed by the router when capacity is available (usually within 1–2 minutes).'
      );
    } catch (error: any) {
      if (error?.name === 'AbortError') return;
      console.error('Error sending order to print:', error);
      alert(error?.message || 'Failed to send order to print. Please try again.');
    } finally {
      setManualPrintLoading(false);

    }
  };


  const handleInitiateWorkflow = async (stage: ReviewStage, options?: { notifyCustomer?: boolean }) => {
    if (!order) return;


    // Only trigger background removal for preBria stage
    if (stage === ('preBria' as unknown as ReviewStage)) {
      try {
        const response = await fetch(`/api/orders/${order.orderId}/trigger-background-removal`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        });

        if (!response.ok) {
          const errorBody = await response.json().catch(() => ({ error: 'Unknown error' }));
          throw new Error(extractApiErrorMessage(errorBody, 'Failed to trigger background removal workflow'));
        }

        await response.json();

        // Refresh order data to update status (workflow step will change)
        await handleRefreshOrder();

        // Show success message (you could add a toast notification here)
        alert('Background removal workflow triggered successfully!');
      } catch (error: any) {
        console.error('Error triggering background removal workflow:', error);
        alert(`Failed to trigger background removal: ${error?.message || error}`);
      }

      return;
    }

    // Trigger book assembly for postBria stage
    if (stage === ('postBria' as unknown as ReviewStage)) {
      try {
        const response = await fetch(`/api/orders/${order.orderId}/trigger-book-assembly`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        });

        if (!response.ok) {
          const errorBody = await response.json().catch(() => ({ error: 'Unknown error' }));
          throw new Error(extractApiErrorMessage(errorBody, 'Failed to trigger book assembly workflow'));
        }

        await response.json();

        // Refresh order data to update status (workflow step will change)
        await handleRefreshOrder();

        // Show success message (you could add a toast notification here)
        alert('Book assembly workflow triggered successfully!');
      } catch (error: any) {
        console.error('Error triggering book assembly workflow:', error);
        alert(`Failed to trigger book assembly: ${error?.message || error}`);
      }

      return;
    }

    if (stage === ('postPdf' as unknown as ReviewStage)) {
      const routeId = String(params.orderId);
      if (finalApprovalRequest.current || approvalRefreshRequired === routeId) return;
      finalApprovalRequest.current = true;
      const isCurrent = () => detailActiveRef.current && currentRouteOrderRef.current === routeId;
      try {
        setFinalApprovalError(null);
        setFinalApprovalLoading(true);

        const response = await fetch(`/api/orders/${order.orderId}/final-approval`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            reviewer: 'Admin reviewer',
            ...(options?.notifyCustomer === false ? { notifyCustomer: false } : {})
          })
        });

        const result = await readJsonResponse<FinalApprovalApiResponse>(response);
        // An operator who writes their own reply is not running a test preview.
        if (response.ok && result.success === true && result.orderId === order.orderId && result.token &&
            options?.notifyCustomer !== false && (result.notification?.sent || result.notification?.skipped)) {
          acceptedDeliveries.current.set(order.orderId, { orderId: order.orderId, token: result.token, notification: result.notification });
        }
        if (!isCurrent()) return;
        if (!response.ok || result.success !== true) {
          throw new Error(
            extractApiErrorMessage(result, 'Failed to initiate customer preview.'),
          );
        }

        if (options?.notifyCustomer !== false && result.notification && !result.notification.sent && !result.notification.skipped) {
          setFinalApprovalError(
            result.notification.reason ||
              'Preview link was generated, but the customer notification was not sent.',
          );
        }

        if (!await fetchOrder(routeId, true) && isCurrent()) setApprovalRefreshRequired(routeId);
      } catch (error: any) {
        if (!isCurrent()) return;
        const refreshed = await fetchOrder(routeId, true);
        if (!isCurrent()) return;
        if (!refreshed) setApprovalRefreshRequired(routeId);
        console.error('Error sending preview to customer:', error);
        setFinalApprovalError(error?.message || 'Failed to create customer preview.');
      } finally {
        finalApprovalRequest.current = false;
        setFinalApprovalLoading(false);
      }

      return;
    }
  };

  const handleCreateManifest = async () => {
    if (!order) return;

    if (!confirm('Create 1-manifest.json from order data? This will upload the manifest to R2 and reset the order to ready_for_processing.')) {
      return;
    }

    setCreatingManifest(true);
    try {
      const response = await fetch(`/api/admin/orders/${order.orderId}/create-manifest`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to create manifest');
      }

      alert('Manifest created successfully! Order has been reset to ready_for_processing.');
      await fetchOrder(order.orderId);
    } catch (error: any) {
      console.error('Error creating manifest:', error);
      alert(error?.message || 'Failed to create manifest. Please try again.');
    } finally {
      setCreatingManifest(false);
    }
  };

  const handleCreate2aManifest = async () => {
    if (!order) return;

    if (!confirm('Create 2A-manifest.json by reusing images from another order with the same character? This will use the generated poses from the source order but keep this order\'s customer information and dedication from the 1-manifest.')) {
      return;
    }

    setCreating2aManifest(true);
    try {
      const response = await fetch(`/api/admin/orders/${order.orderId}/create-2a-manifest`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.details || 'Failed to create 2A manifest');
      }

      alert(`2A manifest created successfully! Images reused from order ${data.sourceOrderId}. Order can now proceed to workflow 2B.`);
      await fetchOrder(order.orderId);
    } catch (error: any) {
      console.error('Error creating 2A manifest:', error);
      alert(error?.message || 'Failed to create 2A manifest. Please try again.');
    } finally {
      setCreating2aManifest(false);
    }
  };

  const handleCreate2bManifest = async () => {
    if (!order) return;

    if (!confirm('Create 2B-manifest.json by reusing images from another order with the same character? This will allow the order to proceed to workflow 3 without regenerating background-removed images.')) {
      return;
    }

    setCreating2bManifest(true);
    try {
      const response = await fetch(`/api/admin/orders/${order.orderId}/create-2b-manifest`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || data.details || 'Failed to create 2B manifest');
      }

      alert(`2B manifest created successfully! Images reused from order ${data.sourceOrderId}. Order can now proceed to workflow 3.`);
      await fetchOrder(order.orderId);
    } catch (error: any) {
      console.error('Error creating 2B manifest:', error);
      alert(error?.message || 'Failed to create 2B manifest. Please try again.');
    } finally {
      setCreating2bManifest(false);
    }
  };

  const handleNormalizeShipping = async () => {
    if (!order) return;

    if (!confirm('Normalize shipping address field names? This will add the expected field names (address_line_1, postal_code, state_code) and clear the missing_shipping error.')) {
      return;
    }

    setNormalizingShipping(true);
    try {
      const response = await fetch(`/api/admin/orders/${order.orderId}/normalize-shipping`, {
        method: 'POST',
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Failed to normalize shipping address');
      }

      alert('Shipping address normalized successfully! Refreshing order data...');
      await fetchOrder(order.orderId);
    } catch (error: any) {
      console.error('[Normalize Shipping] Error:', error);
      alert(`Failed to normalize shipping address: ${error.message}`);
    } finally {
      setNormalizingShipping(false);
    }
  };

  const handleResetOrderRecovery = async () => {
    if (!order) {
      return;
    }

    const nextWorkflow = order.nextWorkflow || '2A';
    if (!confirm(`Reset order to ready for processing?\n\nThis will:\n- Set execution_status to 'ready_for_processing'\n- Set next_workflow to '${nextWorkflow}'\n- Clear error fields and processing state\n- Queue order for router cron\n\nOrder will be picked up by the router cron and sent to workflow ${nextWorkflow}.`)) {
      return;
    }

    setResettingOrder(true);
    try {
      const response = await fetch(`/api/admin/orders/${order.orderId}/reset`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      let data;
      try {
        const text = await response.text();
        data = text ? JSON.parse(text) : {};
      } catch (parseError) {
        throw new Error('Invalid response from server');
      }

      if (!response.ok) {
        throw new Error(data.error || data.details || `Server returned ${response.status}: ${response.statusText}`);
      }

      alert(`Order reset successfully!\n\nExecution Status: ${data.execution_status}\nNext Workflow: ${data.nextWorkflow}\n\nThe order is now ready for the router cron to pick up.`);

      // Refresh the order data
      await fetchOrder(order.orderId);
    } catch (error: any) {
      console.error('[Reset Button] Error resetting order:', error);
      alert(`Failed to reset order: ${error?.message || 'Unknown error'}\n\nCheck browser console for details.`);
    } finally {
      setResettingOrder(false);
    }
  };

  const handleResetOrder = async () => {
    if (!order) return;
    const confirmed = window.confirm(
      'Reset this order to its initial state? This will clear review approvals, customer preview links, and revision history.'
    );
    if (!confirmed) {
      return;
    }

    try {
      setResetting(true);
      setFinalApprovalError(null);

      const response = await fetch(`/api/orders/${order.orderId}/reset`, {
        method: 'POST'
      });

      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        throw new Error(errorBody?.error || 'Failed to reset order');
      }

      const result = await response.json();
      if (result?.success !== true || result.order?.orderId !== order.orderId) throw new Error('Could not verify the reset for this order.');
      acceptedDeliveries.current.delete(order.orderId);
      if (!detailActiveRef.current || currentRouteOrderRef.current !== order.orderId) return;
      setPreviewDelivery(null);
      setApprovalRefreshRequired(null);
      await fetchOrder(order.orderId);
      if (!detailActiveRef.current || currentRouteOrderRef.current !== order.orderId) return;
      setFinalApprovalError(null);
      setFinalApprovalLoading(false);
      chooseStage('preBria' as unknown as ReviewStage);
      setFlagCounts({ preBria: 0, postBria: 0, postPdf: 0 });

      alert('Order reset successfully. You can now re-run the review workflow.');
    } catch (error: any) {
      console.error('Error resetting order:', error);
      alert(error?.message || 'Failed to reset order. Please try again.');
    } finally {
      setResetting(false);
    }
  };

  const siblingOrders = order?.siblingOrders ?? [];
  const totalSiblingCount = order?.totalSiblings ?? siblingOrders.length;
  const showSiblingBanner = !!order && totalSiblingCount > 1;
  const hasSiblingManifestMismatch =
    siblingOrders.length > 1 &&
    siblingOrders.some((sibling) => !!sibling.manifest2aUrl) &&
    siblingOrders.some((sibling) => !sibling.manifest2aUrl);

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="admin-container">
        {/* Header */}
        <div className="mb-8">
          <button
            onClick={() => router.push('/orders')}
            className="flex items-center text-gray-600 hover:text-gray-900 mb-4"
          >
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back to Orders
          </button>

          {printFeedbackBanner}
          {showSiblingBanner && order && (
            <SiblingGroupPanel
              rootOrderId={order.rootOrderId}
              platform={order.platform}
              totalSiblings={totalSiblingCount}
              itemNumber={order.itemNumber}
              siblingOrders={siblingOrders}
              currentOrderId={order.orderId}
              showManifestWarning={hasSiblingManifestMismatch}
              onSelectSibling={(siblingOrderId) => router.push(`/orders/${siblingOrderId}`)}
            />
          )}

          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="min-w-0 flex-1">
              <h1 className="admin-title">{order.characterSpecs?.childName ? order.characterSpecs.childName + '’s book' : (order.displayOrderId || order.orderId)}</h1>
              <p className="mt-2 text-sm [overflow-wrap:anywhere]">{order.displayOrderId || order.orderId}</p>
              <p className="text-gray-600 mt-1">
                {order.customer.firstName} {order.customer.lastName} •{' '}
                <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${
                  order.platform === 'd2c'
                    ? 'bg-purple-100 text-purple-800'
                    : 'bg-orange-100 text-orange-800'
                }`}>
                  {order.platform === 'd2c' ? 'D2C (Website)' : order.platform ? order.platform.charAt(0).toUpperCase() + order.platform.slice(1) : 'Amazon'}
                </span>
              </p>
            </div>
            <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
              {/* Show total flagged count across all stages */}
              {(flagCounts.preBria + flagCounts.postBria + flagCounts.postPdf) > 0 && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border border-gray-200 bg-white text-gray-700">
                  <span className="mr-1 text-[10px] uppercase tracking-wide text-gray-500">
                    Total Flags
                  </span>
                  <FlaggedBadge count={(flagCounts.preBria || 0) + (flagCounts.postBria || 0) + (flagCounts.postPdf || 0)} />
                </span>
              )}
              <ReprintBadge
                count={order.reprintCount ?? 0}
                reason={order.reprintReason}
                note={order.reprintNote}
              />
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border border-gray-200 bg-white text-gray-700">
                <span className="mr-1 text-[10px] uppercase tracking-wide text-gray-500">
                  Order Status
                </span>
                <DualStatusBadge
                  workflowStatus={lifecycleStatus.workflowStatus}
                  technicalStatus={lifecycleStatus.technicalStatus}
                  revisionCount={order?.revisionCount}
                  errors={lifecycleStatus.errors}
                />
              </span>

            </div>
          </div>
        </div>

        {order.isCancelled && (
          <p role="alert" className="mb-4 rounded border border-gray-300 bg-gray-100 p-3 text-sm text-gray-900">
            This order was cancelled in Amazon. No reminders or preview messages will be sent, and it will not be sent to print.
            {(order.gelatoStatus || order.luluStatus || order.printSubmissionId) &&
              ' The printer may already have it: check there and cancel it too.'}
          </p>
        )}
        {workflowRefreshWarning && <p role="status" className="mb-4 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{workflowRefreshWarning}</p>}
        {assemblyRetryError && <p role="alert" className="mb-4 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-900">{assemblyRetryError}</p>}
        {assemblyRetryNotice && <p role="status" className="mb-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900">{assemblyRetryNotice}</p>}
        {order.executionStatus === 'error_requires_manual_review' && !assemblyFailed && !order.errorType?.startsWith('w2a_') && (
          <ManualReviewAlert executionStatus={order.executionStatus} errorMessage={order.errorMessage}
            errorType={order.errorType} retryCount={order.retryCount} workflowStep={order.workflowStep}
            currentWorkflow={order.currentWorkflow} />
        )}
        {backgroundMessage && <p className="mb-3 text-sm font-semibold" role="status">{backgroundMessage}</p>}
        {(stoppedWorkflow || assemblyFailed || order.errorType?.startsWith('w2a_') || isWorkflowProcessing || isWorkflowQueued) && (
          <section className="admin-status-card mb-4 rounded-xl border p-4 sm:p-5"
            aria-label="Workflow status" data-attention={stoppedWorkflow || assemblyFailed || order.errorType?.startsWith('w2a_') || false}>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <h2 className="text-xl font-semibold">{stoppedWorkflow ? (assemblyActive ? 'Book assembly stopped' : 'Background removal stopped') :
                  assemblyFailed ? 'Book assembly stopped' :
                  order.errorType?.startsWith('w2a_') ? 'Character generation needs attention' :
                  isWorkflowProcessing ? humanizeWorkflowStage(order.currentWorkflow || order.nextWorkflow) + ' in progress' : 'Waiting for workflow router'}</h2>
                <p className="mt-1 text-sm text-gray-700 [overflow-wrap:anywhere]">{stoppedWorkflow || assemblyFailed || order.errorType?.startsWith('w2a_')
                  ? order.errorMessage || (assemblyFailed ? 'The last run stopped before finishing the book.' : 'Check the saved run before resuming.')
                  : isWorkflowProcessing ? 'Elapsed time ' + formatElapsedSince(order.startedAt) : 'Next step is ' + humanizeWorkflowStage(order.nextWorkflow) + '.'}</p>
                {order.errorType === 'w2b_stopped_pending' && <p className="mt-2 text-sm font-semibold">
                  Keep completed poses. Resume checks the original Bria request and only queues unfinished backgrounds if safe.
                </p>}
                {isWorkflowQueued && order.nextWorkflow === '2B' && order.retryCount === 1 && (
                  <p className="mt-2 text-sm font-semibold">Refresh to check progress. If still queued, check W1.1 for an active run before running the router. Keep the saved poses.</p>
                )}
                {(assemblyFailed || canCheckAssembly) && <p className="mt-1 text-sm font-semibold">Assembly retry reuses the completed images.</p>}
              </div>
              {order.errorType === 'w2b_stopped_pending' && order.updatedAt && order.startedAt && (
                <button type="button" className="admin-button-primary sm:shrink-0" disabled={checkingBackgrounds} onClick={() => void resumeBackgrounds()}>
                  {checkingBackgrounds ? 'Checking saved poses…' : 'Check and resume backgrounds'}
                </button>
              )}
              {(canCheckAssembly || (assemblyFailed && order.updatedAt && !bookReviewOwnershipIssue(order))) && (
                <button type="button" className="admin-button-primary sm:shrink-0" disabled={retryingAssembly} onClick={() => void retryAssembly(true)}>
                  {retryingAssembly ? 'Checking assembly…' : canCheckAssembly ? 'Check and retry assembly' : 'Retry assembly'}
                </button>
              )}
              {(order.errorType?.startsWith('w2a_') || (isWorkflowProcessing && String(order.currentWorkflow).toLowerCase() === '2a')) && (
                <button type="button" className="admin-button-primary sm:shrink-0" aria-expanded={showCharacterRecovery}
                  onClick={() => setShowCharacterRecovery(!showCharacterRecovery)}>Character generation recovery</button>
              )}
            </div>
          </section>
        )}
        {showCharacterRecovery && <div className="mb-4 rounded-xl border border-gray-200 bg-white p-3">
          <button type="button" onClick={() => setShowCharacterRecovery(false)} className="mb-2 min-h-11 text-sm font-semibold underline">Close recovery</button>
          <OrderW2ARecovery orderId={order.orderId} onRefresh={async () => { await fetchOrder(String(params.orderId), true); }} />
        </div>}
        {order.customerApprovalStatus === 'revision_requested' && correctionPanel}
        <OrderWorkflowDetails key={order.orderId + ':' + (search.get('panel') ?? '')} orderId={order.orderId} initiallyOpen={search.get('panel') === 'workflow'} />

        {/* Review stages */}
        <div className="mb-4 w-full">
          <div className="rounded-xl border border-gray-200 bg-white">

            {/* Stage Tabs */}
            <div className="border-b border-gray-200">
              <nav aria-label="Order stages" className="grid grid-cols-2 gap-1 p-2 sm:grid-cols-4 lg:flex lg:gap-2">
                {stages.map((stage) => {

                  return (
                    <button
                      key={stage.key as unknown as string}
                      ref={activeStage === stage.key ? activeStageTab : undefined}
                      onClick={() => chooseStage(stage.key)}
                      aria-pressed={activeStage === stage.key}
                      className={`min-h-11 min-w-0 rounded-lg px-1 py-2 text-sm font-semibold lg:px-3 ${
                        activeStage === stage.key
                          ? 'bg-[var(--admin-selected)] text-[var(--admin-accent)]'
                          : 'text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      <div className="flex flex-col items-center justify-center gap-1 lg:flex-row lg:gap-2">
                        <span>{stage.label}</span>
                        {(() => {
                          // Lulu stage shows status badge instead of approval badge
                          if (stage.stageKey === 'lulu') {
                            if (order.luluStatus) {
                              const statusColors: Record<string, string> = {
                                CREATED: 'bg-blue-100 text-blue-800 border-blue-200',
                                UNPAID: 'bg-blue-100 text-blue-800 border-blue-200',
                                PAYMENT_IN_PROGRESS: 'bg-blue-100 text-blue-800 border-blue-200',
                                PRODUCTION_DELAYED: 'bg-blue-100 text-blue-800 border-blue-200',
                                PRODUCTION_READY: 'bg-blue-100 text-blue-800 border-blue-200',
                                IN_PRODUCTION: 'bg-indigo-100 text-indigo-800 border-indigo-200',
                                SHIPPED: 'bg-green-100 text-green-800 border-green-200',
                                DELIVERED: 'bg-green-100 text-green-800 border-green-200',
                                REJECTED: 'bg-red-100 text-red-800 border-red-200',
                                CANCELED: 'bg-gray-100 text-gray-800 border-gray-200',
                              };
                              const colors = statusColors[order.luluStatus] || 'bg-gray-100 text-gray-800 border-gray-200';
                              return (
                                <span className={`inline-flex max-w-full items-center [overflow-wrap:anywhere] px-2.5 py-0.5 rounded-full text-xs font-medium border ${colors}`}>
                                  {order.luluStatus}
                                </span>
                              );
                            }
                            return null;
                          }

                          // Use stageKey to access reviewStages (more reliable than stage.key)
                          const stageStatus = order.reviewStages[stage.stageKey]?.status;
                        // Use stageKey (preBria/postBria/postPdf) to look up flag count, not stage.key
                        const stageFlagCount = flagCounts[stage.stageKey] || 0;
                        // Compare with string 'approved' to handle both enum and string values
                        const isApproved = stageStatus === ReviewStageStatus.APPROVED || stageStatus === 'approved';
                        const revisionCount = typeof order.revisionCount === 'number' ? order.revisionCount : 0;
                        const isSecondReview = revisionCount >= 1;

                        // Debug logging for badge state
                        if (stage.stageKey === 'preBria' || stage.stageKey === 'postBria' || stage.stageKey === 'postPdf') {
                        }

                        // Check if stage has been reached
                        // Pre-Bria: always reached if order exists
                        // Post-Bria: reached if preBria is approved
                        // Post-PDF: reached if postBria is approved
                        let hasBeenReached = false;
                        if (stage.stageKey === 'preBria') {
                          hasBeenReached = true; // First stage is always reachable
                        } else if (stage.stageKey === 'postBria') {
                          hasBeenReached = order.reviewStages.preBria?.status === ReviewStageStatus.APPROVED || order.reviewStages.preBria?.status === 'approved';
                        } else if (stage.stageKey === 'postPdf') {
                          hasBeenReached = order.reviewStages.postBria?.status === ReviewStageStatus.APPROVED || order.reviewStages.postBria?.status === 'approved';
                        }

                        // Priority: Approved > Flags > Pending
                        if (isApproved) {
                          return (
                            <span className="inline-flex max-w-full items-center [overflow-wrap:anywhere] px-2.5 py-0.5 rounded-full text-xs font-medium border bg-green-100 text-green-800 border-green-200">
                              Approved
                            </span>
                          );
                        } else if (stageFlagCount > 0) {
                          // Show flags if they exist, regardless of whether stage has been "reached"
                          // Flags indicate work that needs attention, so always show them
                          return <FlaggedBadge count={stageFlagCount} />;
                        } else if (hasBeenReached) {
                          // Stage reached but no flags - show Pending with appropriate color
                          // Use yellow colors if in second review, otherwise gray
                          const pendingColors = isSecondReview
                            ? 'bg-yellow-50 text-yellow-700 border-yellow-200'
                            : 'bg-gray-100 text-gray-600 border-gray-200';
                          return (
                            <span className={`inline-flex max-w-full items-center [overflow-wrap:anywhere] px-2.5 py-0.5 rounded-full text-xs font-medium border ${pendingColors}`}>
                              Pending
                            </span>
                          );
                        } else {
                          // Stage not reached yet - show Pending
                          return (
                            <span className="inline-flex max-w-full items-center [overflow-wrap:anywhere] px-2.5 py-0.5 rounded-full text-xs font-medium border bg-gray-100 text-gray-600 border-gray-200">
                              Pending
                        </span>
                          );
                        }
                      })()}
                    </div>
                  </button>
                  );
                })}
              </nav>
            </div>

            {/* Stage Content */}
            <div className="border-t border-gray-200 p-3 sm:p-5">
              {activeStage === ('preBria' as unknown as ReviewStage) && (
                <PreBriaStage
                  orderId={order.orderId}
                  order={order}
                  isApproved={order.reviewStages.preBria?.status === ReviewStageStatus.APPROVED || order.reviewStages.preBria?.status === 'approved'}
                  onApprove={async (status) => await handleStageApprove('preBria' as unknown as ReviewStage, status)}
                  onInitiateWorkflow={() => handleInitiateWorkflow('preBria' as unknown as ReviewStage)}
                  onRefresh={handleRefreshOrder}
                  onOrderUpdate={handleOrderUpdate}
                />
              )}

              {activeStage === ('postBria' as unknown as ReviewStage) && (
                <PostBriaStage
                  orderId={order.orderId}
                  order={order}
                  isApproved={order.reviewStages.postBria?.status === ReviewStageStatus.APPROVED || order.reviewStages.postBria?.status === 'approved'}
                  onApprove={async (status) => await handleStageApprove('postBria' as unknown as ReviewStage, status)}
                  onInitiateWorkflow={() => handleInitiateWorkflow('postBria' as unknown as ReviewStage)}
                  onRefresh={handleRefreshOrder}
                  onOrderUpdate={handleOrderUpdate}
                />
              )}

              {activeStage === ('postPdf' as unknown as ReviewStage) && (
                waitingForAssembly
                  ? <p role="status" className="p-4 text-gray-700">Waiting for the new book assembly before showing pages.</p>
                  : <PostPdfStage
                      key={order.orderId + ':' + (order.manifest3Url || order.workflowStep)}
                      orderId={order.orderId}
                      order={order}
                      isApproved={order.reviewStages.postPdf?.status === ReviewStageStatus.APPROVED || order.reviewStages.postPdf?.status === 'approved'}
                      onApprove={async (status) => await handleStageApprove('postPdf' as unknown as ReviewStage, status)}
                      onInitiateWorkflow={(options) => handleInitiateWorkflow('postPdf' as unknown as ReviewStage, options)}
                      onRefresh={handleRefreshOrder}
                      finalApprovalResult={previewDelivery?.orderId === order.orderId && previewDelivery.token === order.customerPreview?.token && order.customerPreview?.url
                        ? { previewUrl: order.customerPreview.url, token: previewDelivery.token, notification: previewDelivery.notification } : null}
                      finalApprovalError={finalApprovalError}
                      finalApprovalLoading={finalApprovalLoading || finalApprovalRequest.current}
                      approvalRefreshRequired={approvalRefreshRequired === params.orderId}
                      onSendToPrint={() => handleSendToPrint('post-pdf-stage')}
                      printActionDisabled={printActionDisabled}
                      printQueued={isPrintWorkflowQueued(order)}
                      printActionPending={printActionPending}
                      onViewPrintStatus={() => chooseStage('lulu' as unknown as ReviewStage)}
                    />
              )}

              {activeStage === ('lulu' as unknown as ReviewStage) && order.customerApprovalStatus === 'admin_override' && (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
                  <strong>{ADMIN_OVERRIDE_LABEL}</strong>
                  {order.printOverride && <p className="mt-1 break-words">{order.printOverride.actor} · {formatDate(order.printOverride.decidedAt)}</p>}
                  <p className="mt-1">The customer did not approve this proof. Approval reminders have stopped.</p>
                </div>
              )}
              {activeStage === ('lulu' as unknown as ReviewStage) && !(order.printProvider === 'gelato' && (order.printSubmissionId || order.gelatoOrderId)) && (
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-gray-50 p-4">
                  <div><h2 className="font-semibold">Print actions</h2><p className="text-sm text-gray-600">{order.customerApprovalStatus === 'pending' && !order.isWorkflowTest
                ? 'The customer has not responded. Confirming will record an admin override and close the proof.'
                : 'Review eligibility and confirm any submission before sending.'}</p></div>
              <button
                type="button"
                onClick={handleManualSendToPrint}
                disabled={manualPrintLoading || printActionPending || (!(order.printProvider === 'gelato' && (order.printSubmissionId || order.gelatoOrderId)) && printActionDisabled)}
                className="admin-button-primary"
              >
                {manualPrintLoading || printActionPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Sending...
                  </>
                ) : (
                  <>
                    <Printer className="h-4 w-4 mr-2" />
                    {order.printProvider === 'gelato' ? order.printSubmissionId || order.gelatoOrderId ? 'View Print Status' : isPrintWorkflowQueued(order) ? 'Print preparation queued' : order.isWorkflowTest ? 'Prepare Print File' : 'Create Gelato Draft' : 'Send to Print'}
                  </>
                )}
              </button>
                </div>
              )}
              {activeStage === ('lulu' as unknown as ReviewStage) && (order.printProvider === 'gelato' ? <GelatoStage order={order} onRefresh={handleRefreshOrder} /> :
                <LuluStage
                  orderId={order.orderId}
                  order={order}
                  onRefresh={handleRefreshOrder}
                  onRefreshStatus={handleRefreshLuluStatus}
                  onCancelOrder={handleCancelLuluOrder}
                />
              )}
            </div>
          </div>
        </div>
        {/* Recovery Actions Section - Only show if there are actual recovery actions available */}
        {hasSiblingManifestMismatch && (
          <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 mb-8">
            <p className="text-sm font-semibold text-yellow-900">
              Sibling manifest mismatch
            </p>
            <p className="mt-1 text-sm text-yellow-800">
              Not all books in this group have a 2A manifest. Some siblings may have stalled in workflow 2A and should be reviewed together.
            </p>
          </div>
        )}

        {order && (() => {
          // Check which buttons would actually be visible
          const canShowCreate1Manifest = !order.oneManifestUrl;

          const canShowCreate2aManifest = order.oneManifestUrl &&
                                          !order.manifest2aUrl &&
                                          order.characterHash &&
                                          order.r2Assets?.sharedImageInfo?.hasSource2aManifest;

          const canShowCreate2bManifest = (order.manifest2aUrl || (order.oneManifestUrl && order.r2Assets?.sharedImageInfo?.hasSource2aManifest)) &&
                                          !order.manifest2bUrl &&
                                          order.characterHash &&
                                          order.r2Assets?.sharedImageInfo?.hasSource2bManifest;

          const canShowNormalizeShipping = order.error_type === 'missing_shipping' &&
                                          order.shipping_address &&
                                          typeof order.shipping_address === 'object';

          // Only show section if at least one button would be visible
          const hasAnyRecoveryAction = canShowCreate1Manifest ||
                                      canShowCreate2aManifest ||
                                      canShowCreate2bManifest ||
                                      canShowRecoveryReset ||
                                      canShowNormalizeShipping;

          return hasAnyRecoveryAction;
        })() && (
          <details className="admin-order-details">
            <summary>Other recovery actions</summary>
            <div className="mt-3 flex flex-wrap gap-2">
              {!order.oneManifestUrl && (
                <button
                  type="button"
                  onClick={handleCreateManifest}
                  disabled={creatingManifest}
                  className="inline-flex items-center px-3 py-1.5 border border-yellow-300 rounded-md text-sm font-medium text-yellow-800 bg-white hover:bg-yellow-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-yellow-500 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {creatingManifest ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Creating...
                    </>
                  ) : (
                    <>
                      Create 1-Manifest
                    </>
                  )}
                </button>
              )}
              {/* Show 2A button if: has 1-manifest, has characterHash, no 2A manifest, and source order with 2A manifest exists */}
              {order.oneManifestUrl &&
                               !order.manifest2aUrl &&
                               order.characterHash &&
                               order.r2Assets?.sharedImageInfo?.hasSource2aManifest && (
                <button
                  type="button"
                  onClick={handleCreate2aManifest}
                  disabled={creating2aManifest}
                  className="inline-flex items-center px-3 py-1.5 border border-blue-300 rounded-md text-sm font-medium text-blue-800 bg-white hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-blue-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  title="Create 2A manifest by reusing images from another order with the same character. This will use the generated poses from the source order but keep this order's customer information and dedication from the 1-manifest."
                >
                  {creating2aManifest ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Creating 2A...
                    </>
                  ) : (
                    <>
                      Create 2A Manifest (Reuse Images)
                    </>
                  )}
                </button>
              )}
              {/* Show 2B button if: has 2A manifest (or 1-manifest if source 2A exists), has characterHash, no 2B manifest, and source order with 2B manifest exists */}
              {(() => {
                const has2aOrCanCreate2a = order.manifest2aUrl || (order.oneManifestUrl && order.r2Assets?.sharedImageInfo?.hasSource2aManifest);
                return has2aOrCanCreate2a &&
                               !order.manifest2bUrl &&
                               order.characterHash &&
                               order.r2Assets?.sharedImageInfo?.hasSource2bManifest;
              })() && (
                <button
                  type="button"
                  onClick={handleCreate2bManifest}
                  disabled={creating2bManifest}
                  className="inline-flex items-center px-3 py-1.5 border border-blue-300 rounded-md text-sm font-medium text-blue-800 bg-white hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-blue-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  title="Create 2B manifest by reusing images from another order with the same character. This will allow the order to proceed to workflow 3 without regenerating background-removed images."
                >
                  {creating2bManifest ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Creating 2B...
                    </>
                  ) : (
                    <>
                      Create 2B Manifest (Reuse Images)
                    </>
                  )}
                </button>
              )}
              {canShowRecoveryReset && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    handleResetOrderRecovery();
                  }}
                  disabled={resettingOrder || order.errorType?.startsWith('w2a_')}
                  className="inline-flex items-center px-3 py-1.5 border border-yellow-300 rounded-md text-sm font-medium text-yellow-800 bg-white hover:bg-yellow-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-yellow-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  title={order.executionStatus === 'processing'
                    ? 'Reset order stuck in processing state'
                    : 'Reset order to ready for processing'}
                >
                  {resettingOrder ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Resetting...
                    </>
                  ) : (
                    <>
                      Reset Order
                    </>
                  )}
                </button>
              )}
              {order.error_type === 'missing_shipping' &&
               order.shipping_address &&
               typeof order.shipping_address === 'object' && (
                <button
                  type="button"
                  onClick={handleNormalizeShipping}
                  disabled={normalizingShipping}
                  className="inline-flex items-center px-3 py-1.5 border border-blue-300 rounded-md text-sm font-medium text-blue-800 bg-white hover:bg-blue-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-blue-500 disabled:opacity-60 disabled:cursor-not-allowed"
                  title="Fix shipping address field names to match n8n workflow validation requirements"
                >
                  {normalizingShipping ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Normalizing...
                    </>
                  ) : (
                    <>
                      Fix Shipping Address Fields
                    </>
                  )}
                </button>
              )}
            </div>
          </details>
        )}

        {/* Order Information Banner */}
        <details className="admin-order-details mb-4">
          <summary>Order details and advanced actions</summary>
          <div className="mt-4">
          {/* Status & Progress Section */}
          <div className="mb-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-gray-900">Order information</h2>
            </div>
            {order.customerApprovalStatus !== 'revision_requested' && correctionPanel}
            {order.status === OrderStatus.AI_GENERATION_IN_PROGRESS && (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-blue-900">AI Generation in Progress</p>
                    <p className="text-sm text-blue-700">
                      Character assets are being generated. This process typically takes 10-30 minutes.
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm text-blue-700">Started: <span className="whitespace-nowrap">{order.aiGenerationStartedAt ? formatDate(order.aiGenerationStartedAt) : 'N/A'}</span></p>
                    <p className="text-xs text-blue-600">
                      Elapsed: {order.aiGenerationStartedAt ?
                        Math.floor((new Date().getTime() - new Date(order.aiGenerationStartedAt).getTime()) / (1000 * 60)) + ' minutes' :
                        'Unknown'
                      }
                    </p>
                  </div>
                </div>
              </div>
            )}

              {enableResetButton && (
                <button
                  type="button"
                  onClick={handleResetOrder}
                  disabled={resetting || order.errorType?.startsWith('w2a_')}
                  className="inline-flex items-center px-3 py-1.5 border border-gray-300 rounded-md text-sm font-medium text-gray-700 bg-white hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-blue-500 disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap"
                  title="Reset order to initial state (development only)"
                >
                  {resetting ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Resetting...
                    </>
                  ) : (
                    <>
                      <RotateCcw className="h-4 w-4 mr-2" />
                      Reset Order (Dev)
                    </>
                  )}
                </button>
              )}
            {/* Force Regeneration Section */}
            {!order.isCancelled && <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 mb-6">
              <h3 className="text-sm font-semibold text-yellow-900 mb-3">Force Regeneration</h3>
              <p className="text-xs text-yellow-800 mb-3">
                Clear workflow status fields and trigger regeneration. This will recreate assets even if they already exist.
              </p>
              {order.errorType?.startsWith('w2a_') && <p className="mb-3 text-sm text-yellow-900">
                Character generation is on hold. <Link className="font-medium underline" href={`/admin/w2a-recovery?orderId=${encodeURIComponent(order.orderId)}`}>Open W2A Recovery</Link> to check a safe continuation that preserves existing images.
              </p>}
              <div className="flex flex-wrap gap-2">
                <button disabled={order.errorType?.startsWith('w2a_')}
                  onClick={async () => {
                    if (!confirm('This makes a new base character and all new poses. To keep the current base, use "Redo all poses from this base" under Base Character instead. Continue?')) return;
                    try {
                      const res = await fetch(`/api/admin/orders/${order.orderId}/regenerate-2a`, { method: 'POST' });
                      const data = await res.json();
                      // Prefer server-provided details for debugging
                      if (!res.ok) {
                        const msgParts = [
                          data?.error || 'Failed to regenerate 2A',
                          data?.details ? `Details: ${data.details}` : null,
                          data?.code ? `Code: ${data.code}` : null,
                          data?.hint ? `Hint: ${data.hint}` : null,
                        ].filter(Boolean);
                        throw new Error(msgParts.join('\n'));
                      }
                      alert('2A regeneration queued successfully');
                      // Refresh order data
                      window.location.reload();
                    } catch (error: any) {
                      alert(`Error: ${error.message}`);
                    }
                  }}
                  className="px-3 py-1.5 text-xs font-medium bg-yellow-600 text-white rounded hover:bg-yellow-700 focus:outline-none focus:ring-2 focus:ring-yellow-500"
                >
                  Regenerate 2A
                </button>
                <button disabled={order.errorType?.startsWith('w2a_')}
                  onClick={async () => {
                    if (!confirm('This will clear 2B assets and regenerate. Continue?')) return;
                    try {
                      const res = await fetch(`/api/admin/orders/${order.orderId}/regenerate-2b`, { method: 'POST' });
                      const data = await res.json();
                      if (!res.ok) throw new Error(data.error || 'Failed to regenerate 2B');
                      alert('2B regeneration queued successfully');
                      // Refresh order data
                      window.location.reload();
                    } catch (error: any) {
                      alert(`Error: ${error.message}`);
                    }
                  }}
                  className="px-3 py-1.5 text-xs font-medium bg-yellow-600 text-white rounded hover:bg-yellow-700 focus:outline-none focus:ring-2 focus:ring-yellow-500"
                >
                  Regenerate 2B
                </button>
                <button
                  disabled={retryingAssembly || (Boolean(bookReviewOwnershipIssue(order)) && !canCheckAssembly)}
                  title={order.currentWorkflow === '3' ? 'Verify W3 stopped before retrying' : bookReviewOwnershipIssue(order) ?? undefined}
                  onClick={() => void retryAssembly(false)}
                  className="px-3 py-1.5 text-xs font-medium bg-yellow-600 text-white rounded hover:bg-yellow-700 focus:outline-none focus:ring-2 focus:ring-yellow-500"
                >
                  Regenerate 3
                </button>
                <button
                  onClick={async () => {
                    if (order.printProvider === 'gelato' && (order.printSubmissionId || order.gelatoOrderId)) return;
                    if (!confirm('This will clear 4 (Print Fulfillment) status and regenerate. Continue?')) return;
                    try {
                      const isReprint =
                        String(order.lifecycle_status || '').toLowerCase() === 'recently_delivered' ||
                        String(order.lifecycle_status || '').toLowerCase() === 'archived';
                      const reason = isReprint
                        ? window.prompt('Optional reprint reason (blank for default):')?.trim()
                        : undefined;
                      const note = isReprint
                        ? window.prompt('Optional reprint note (internal):')?.trim()
                        : undefined;
                      const res = await fetch(`/api/admin/orders/${order.orderId}/regenerate-4`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          ...(reason ? { reprint_reason: reason } : {}),
                          ...(note ? { reprint_note: note } : {}),
                        }),
                      });
                      const data = await res.json();
                      // Prefer server-provided details for debugging
                      if (!res.ok) {
                        const msgParts = [
                          data?.error || 'Failed to regenerate 4',
                          data?.details ? `Details: ${data.details}` : null,
                          data?.code ? `Code: ${data.code}` : null,
                          data?.hint ? `Hint: ${data.hint}` : null,
                        ].filter(Boolean);
                        throw new Error(msgParts.join('\n'));
                      }
                      alert(data?.message || '4 regeneration queued successfully');
                      window.location.reload();
                    } catch (error: any) {
                      alert(`Error: ${error.message}`);
                    }
                  }}
                  disabled={order.errorType?.startsWith('w2a_') || order.printProvider === 'gelato' && Boolean(order.printSubmissionId || order.gelatoOrderId)}
                  title={order.printProvider === 'gelato' && (order.printSubmissionId || order.gelatoOrderId) ? 'Use Print Status to inspect or recover the existing Gelato submission.' : undefined}
                  className="px-3 py-1.5 text-xs font-medium bg-yellow-600 text-white rounded hover:bg-yellow-700 focus:outline-none focus:ring-2 focus:ring-yellow-500 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Regenerate 4
                </button>
              </div>
            </div>}
          </div>

          {/* Character & Book Details */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
            {/* Character Information (editable) */}
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-gray-200 pb-2">
                <h3 className="text-md font-semibold text-gray-900">Character Details</h3>
                {!editingSpecs && (
                  <button
                    onClick={() => {
                      setSpecsForm({
                        childName: order.characterSpecs?.childName ?? '',
                        age: String(order.characterSpecs?.age ?? ''),
                        skinTone: order.characterSpecs?.skinTone ?? '',
                        hairColor: order.characterSpecs?.hairColor ?? '',
                        hairStyle: order.characterSpecs?.hairStyle ?? '',
                        pronouns: order.characterSpecs?.pronouns ?? '',
                        animalGuide: order.characterSpecs?.animalGuide ?? '',
                        clothingStyle: order.characterSpecs?.clothingStyle ?? '',
                        favoriteColor: order.characterSpecs?.favoriteColor ?? '',
                        hometown: order.characterSpecs?.hometown ?? '',
                      });
                      setEditingSpecs(true);
                    }}
                    className="px-2 py-1 text-xs font-medium text-indigo-600 hover:text-indigo-800 hover:bg-indigo-50 rounded transition-colors"
                  >
                    Edit
                  </button>
                )}
              </div>

              {editingSpecs ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      { key: 'childName', label: "Child's Name" },
                      { key: 'age', label: 'Age', type: 'number' },
                      { key: 'skinTone', label: 'Skin Tone' },
                      { key: 'hairColor', label: 'Hair Color' },
                      { key: 'hairStyle', label: 'Hair Style' },
                      { key: 'pronouns', label: 'Pronouns' },
                      { key: 'animalGuide', label: 'Animal Guide' },
                      { key: 'clothingStyle', label: 'Clothing' },
                      { key: 'favoriteColor', label: 'Favorite Color' },
                      { key: 'hometown', label: 'Hometown' },
                    ].map(({ key, label, type }) => (
                      <div key={key}>
                        <label className="block text-xs font-medium text-gray-700 mb-1">{label}</label>
                        <input
                          type={type || 'text'}
                          value={specsForm[key] ?? ''}
                          onChange={(e) => setSpecsForm(prev => ({ ...prev, [key]: e.target.value }))}
                          className="w-full px-2 py-1 text-sm border border-gray-300 rounded focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center gap-2 pt-2">
                    <button
                      disabled={savingSpecs}
                      onClick={async () => {
                        if (!confirm('This will update character specs, rebuild the manifest, and regenerate from W2A. All downstream work (2A, 2B, W3) will be re-done. Continue?')) return;
                        setSavingSpecs(true);
                        try {
                          const specs: Record<string, unknown> = { ...specsForm };
                          if (specs.age) specs.age = Number(specs.age);
                          const resp = await fetch(`/api/admin/orders/${order.orderId}/character-specs`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ specs }),
                          });
                          const result = await resp.json();
                          if (!resp.ok) throw new Error(result.error || 'Update failed');
                          const redraw = await fetch(`/api/admin/orders/${order.orderId}/regenerate-2a`, { method: 'POST' });
                          if (!redraw.ok) {
                            const problem = await redraw.json().catch(() => ({}));
                            throw new Error(`The details were saved, but the images were not queued to be redrawn. ${problem.error || ''}`);
                          }
                          alert('Character specs updated. Order queued for W2A regeneration.');
                          setEditingSpecs(false);
                          await fetchOrder(order.orderId);
                        } catch (err: any) {
                          alert(`Error: ${err.message}`);
                        } finally {
                          setSavingSpecs(false);
                        }
                      }}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-indigo-600 rounded hover:bg-indigo-700 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    >
                      {savingSpecs ? 'Saving...' : 'Save & Regenerate from 2A'}
                    </button>
                    <button
                      disabled={savingSpecs}
                      onClick={() => setEditingSpecs(false)}
                      className="px-3 py-1.5 text-xs font-medium text-gray-600 bg-gray-100 rounded hover:bg-gray-200 disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p className="text-sm font-medium text-gray-900">Child's Name</p>
                    <p className="text-sm text-gray-600">{order.characterSpecs?.childName || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Age</p>
                    <p className="text-sm text-gray-600">{order.characterSpecs?.age || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Skin Tone</p>
                    <p className="text-sm text-gray-600 capitalize">{order.characterSpecs?.skinTone || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Hair</p>
                    <p className="text-sm text-gray-600 capitalize">{order.characterSpecs?.hairColor || 'N/A'} {order.characterSpecs?.hairStyle || ''}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Animal Guide</p>
                    <p className="text-sm text-gray-600 capitalize">{order.characterSpecs?.animalGuide || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Clothing</p>
                    <p className="text-sm text-gray-600 capitalize">{order.characterSpecs?.clothingStyle || 'N/A'}</p>
                  </div>
                </div>
              )}
            </div>

            {/* Book & Order Information */}
            <div className="space-y-4">
              <h3 className="text-md font-semibold text-gray-900 border-b border-gray-200 pb-2">Book & Order Info</h3>
              {order.isWorkflowTest && <UpdatedTestBookCopy orderId={order.orderId} />}
              <div className="space-y-3">
                <div>
                  <p className="text-sm font-medium text-gray-900">Book Title</p>
                  <p className="text-sm text-gray-600">
                    {order.characterSpecs?.childName
                      ? `${order.characterSpecs.childName}'s Inner Voice`
                      : 'N/A'}
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p className="text-sm font-medium text-gray-900">Format</p>
                    <p className="text-sm text-gray-600">{order.bookSpecs?.format || 'N/A'}</p>
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-900">Pages</p>
                    <p className="text-sm text-gray-600">{order.bookSpecs?.totalPages || 'N/A'}</p>
                  </div>
                </div>
                <div>
                  <p className="text-sm font-medium text-gray-900">Customer</p>
                  <p className="text-sm text-gray-600">{order.customerEmail || 'N/A'}</p>
                </div>
                <div>
                  <p className="text-sm font-medium text-gray-900">Order Date</p>
                  <p className="whitespace-nowrap text-sm text-gray-600">{formatDate(order.orderDate)}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Technical Details (Collapsible) */}
          {(order.characterHash || order.orderId) && (
            <div className="border-t border-gray-200 pt-4">
              <details className="group">
                <summary className="cursor-pointer text-sm font-medium text-gray-700 hover:text-gray-900">
                  Technical Details & R2 Links
                  <span className="ml-2 text-xs text-gray-500 group-open:hidden">(click to expand)</span>
                </summary>
                <div className="mt-3 space-y-2 text-xs text-gray-600">
                  {/* Internal Order ID (UUID) - only show for D2C where display ID differs */}
                  {order.platform === 'd2c' && (
                    <div>
                      <span className="font-medium">Internal Order ID:</span> {order.orderId}
                    </div>
                  )}
                  {order.characterHash && (
                    <div>
                      <span className="font-medium">Character Hash:</span>{' '}
                      <a
                        href={`https://dash.cloudflare.com/3daae940fcb6fc5b8bbd9bb8fcc62854/r2/default/buckets/little-hero-assets?prefix=${encodeURIComponent(
                          `${buildCharacterAssetPrefix(
                            order.characterHash,
                            detailOrderPathContext?.bookId ?? order.bookContext?.bookId ?? order.project,
                          )}/`,
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 hover:text-blue-800 hover:underline"
                      >
                        {order.characterHash}
                      </a>
                    </div>
                  )}
                  <div>
                    <span className="font-medium">Order Folder:</span>{' '}
                    <a
                      href={`https://dash.cloudflare.com/3daae940fcb6fc5b8bbd9bb8fcc62854/r2/default/buckets/little-hero-orders?prefix=${encodeURIComponent(
                        `${detailOrderPathContext?.orderPrefix ?? manifestOrderPrefix ?? order.orderId}/`,
                      )}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-600 hover:text-blue-800 hover:underline"
                    >
                      View in R2
                    </a>
                  </div>
                </div>
              </details>
            </div>
          )}
          </div>
        </details>

      </div>
    </div>
  );
}
