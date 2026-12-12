'use client';

import { bookReviewOwnershipIssue } from '@/lib/book-review-ownership';
import { useEffect, useState, useRef, useCallback } from 'react';
import {
  CheckCircle,
  Play,
  Download,
  Flag,
  Loader2,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Clipboard,
  Printer,
  X,
} from 'lucide-react';
import { setFlaggedCount } from '@/lib/review-state';
import { Order } from '@/types/order';
import { extractApiErrorMessage } from '@/lib/error-handler';
import { AssetGrid } from '@/components/assets/asset-grid';
import { ReviewImage } from '@/components/assets/review-image';
import { reviewImageSources } from '@/lib/books/review-image-sources';
import { formatDate } from '@/lib/utils';
import {
  normalizeManifestPageLabel,
  resolveReviewPageContext,
} from '@/lib/books/review-page-plan';
import { resolveOrderPathContext } from '@/lib/order-paths';

const PDFJS_VERSION = '5.4.394';
let pdfjsLibSingleton: typeof import('pdfjs-dist') | null = null;
let pdfjsLibPromise: Promise<typeof import('pdfjs-dist')> | null = null;

async function loadPdfjs(workerOverride?: string) {
  if (pdfjsLibSingleton) {
    if (workerOverride && typeof window !== 'undefined') {
      pdfjsLibSingleton.GlobalWorkerOptions.workerSrc = workerOverride;
    }
    return pdfjsLibSingleton;
  }

  if (typeof window === 'undefined') {
    throw new Error('PDF.js can only be loaded in the browser');
  }

  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('pdfjs-dist').then((lib) => {
      const workerSrc =
        workerOverride ??
        `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;

      lib.GlobalWorkerOptions.workerSrc = workerSrc;
      pdfjsLibSingleton = lib;
      return lib;
    });
  }

  const lib = await pdfjsLibPromise;

  if (workerOverride && typeof window !== 'undefined') {
    lib.GlobalWorkerOptions.workerSrc = workerOverride;
}

  return lib;
}

interface FinalApprovalStateProps {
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

interface PostPdfStageProps {
  orderId: string;
  order: Order;
  isApproved: boolean;
  onApprove: (nextStatus: 'approved' | 'pending') => void;
  onInitiateWorkflow: () => void;
  onRefresh?: () => void;
  finalApprovalResult?: FinalApprovalStateProps | null;
  finalApprovalError?: string | null;
  approvalRefreshRequired?: boolean;
  finalApprovalLoading?: boolean;
  onSendToPrint?: () => Promise<{ message?: string } | void> | { message?: string } | void;
  printActionDisabled?: boolean;
  printActionPending?: boolean;
  onViewPrintStatus?: () => void;
  onOrderUpdate?: (updates: Partial<Order>) => void;
}

interface PageData {
  pageNumber: number;
  pageLabel: string;
  pageType?: string;
  storyPageNumber?: number | null;
  previewImageUrl: string;
  reviewImageSources?: string[];
  cloudflareImageId?: string;
  r2Key?: string;
}

interface CoverData {
  sources: string[];
  isFrontCover?: boolean; // true for front cover (right half), false for back cover (left half)
  isBackCover?: boolean;
}

interface SpreadData {
  spreadNumber: number;
  leftPage?: PageData;
  rightPage?: PageData;
  coverData?: CoverData; // For cover spreads
  isCover: boolean;
  isBackCover: boolean;
}

// Asset interface for AssetGrid component
interface Asset {
  id: string;
  name: string;
  url: string;
  reviewImageSources?: readonly string[];
  isFlagged: boolean;
  hasTransparentBackground?: boolean;
  isMissing?: boolean;
  status?: string;
  reviewReason?: string;
  attempts?: number;
  comparisonMode?: 'reference' | 'background' | null;
  comparisonImageUrl?: string;
  comparisonLabel?: string;
  poseNumber?: number;
  pageNumber?: number;
  onFlip?: () => void;
  isFlipping?: boolean;
  r2Key?: string; // R2 key for replacement operations
}

// Create spreads from pages, including cover pages if cover image is available
function createSpreads(pages: PageData[], coverSources: string[]): SpreadData[] {
  const spreads: SpreadData[] = [];
  const orderedPages = [...pages].sort((left, right) => left.pageNumber - right.pageNumber);
  
  // Add front cover spread (blank left, cover right half) if cover is available
  if (coverSources.length) {
    spreads.push({
      spreadNumber: 0,
      leftPage: undefined, // Blank inside cover
      rightPage: undefined,
      coverData: {
        sources: coverSources,
        isFrontCover: true,
        isBackCover: false
      },
      isCover: true,
      isBackCover: false
    });
  }
  
  if (orderedPages.length > 0) {
    spreads.push({
      spreadNumber: spreads.length,
      leftPage: undefined, // Blank inside cover
      rightPage: orderedPages[0],
      isCover: false,
      isBackCover: false
    });
  }
  
  // Interior spreads: after the first right-hand page, pair remaining pages sequentially.
  for (let i = 1; i < orderedPages.length; i += 2) {
    spreads.push({
      spreadNumber: spreads.length,
      leftPage: orderedPages[i],
      rightPage: orderedPages[i + 1] || undefined,
      isCover: false,
      isBackCover: false
    });
  }
  
  // Add back cover spread (cover left half, blank right) if cover is available
  if (coverSources.length) {
    spreads.push({
      spreadNumber: spreads.length,
      leftPage: undefined,
      rightPage: undefined, // Blank inside back cover
      coverData: {
        sources: coverSources,
        isFrontCover: false,
        isBackCover: true
      },
      isCover: false,
      isBackCover: true
    });
  }
  
  return spreads;
}

function getPageTitle(page: PageData): string {
  const pageType = String(page.pageType || '').toLowerCase();

  if (pageType === 'title') return 'Title Page';
  if (pageType === 'blank') return 'Blank Page';
  if (pageType === 'dedication') return 'Dedication Page';
  if (page.storyPageNumber) return `Story Page ${page.storyPageNumber}`;
  return `Page ${page.pageLabel.toUpperCase()}`;
}

export function PostPdfStage({
  orderId,
  order,
  isApproved,
  onApprove,
  onInitiateWorkflow,
  onRefresh,
  finalApprovalResult,
  finalApprovalError,
  approvalRefreshRequired,
  finalApprovalLoading,
  onSendToPrint,
  printActionDisabled = false,
  printActionPending = false,
  onOrderUpdate,
  onViewPrintStatus,
}: PostPdfStageProps) {
  const [approveStageConfirmed, setApproveStageConfirmed] = useState(!!isApproved);
  
  // Update approveStageConfirmed when isApproved prop changes
  useEffect(() => {
    setApproveStageConfirmed(!!isApproved);
  }, [isApproved]);

  const [pdfAsset, setPdfAsset] = useState({
    id: 'compiled-pdf',
    name: 'Compiled PDF',
    url: '',
    isFlagged: false,
    exists: false,
    loading: true,
    error: null as string | null
  });

  const [pages, setPages] = useState<PageData[]>([]);
  const [spreads, setSpreads] = useState<SpreadData[]>([]);
  const [currentSpreadIndex, setCurrentSpreadIndex] = useState(0);
  const [loadingPages, setLoadingPages] = useState(false);
  const [pagesError, setPagesError] = useState<string | null>(null);
  const [pageAssets, setPageAssets] = useState<Asset[]>([]);
  const [isReplacing, setIsReplacing] = useState<string | null>(null);
  // Track pages that the user has manually unflagged (persist across re-renders)
  const manuallyUnflaggedRef = useRef<Set<string>>(new Set());
  // Track pages that the user has manually flagged (persist across re-renders)
  const manuallyFlaggedRef = useRef<Set<string>>(new Set());
  const [copied, setCopied] = useState(false);
  const [sendingToPrint, setSendingToPrint] = useState(false);
  const [generatingPdf, setGeneratingPdf] = useState(false);

  const previewUrl =
    finalApprovalResult?.previewUrl || order.customerPreview?.url || null;
  const previewToken = finalApprovalResult?.token || order.customerPreview?.token;
  const previewRequestedAt =
    finalApprovalResult?.requestedAt ||
    order.customerPreview?.requestedAt ||
    order.customerApprovalRequestedAt;
  const previewExpiresAt = order.customerPreview?.expiresAt;
  const finalApprovalIsLoading = Boolean(finalApprovalLoading);
  const hasExistingPreview = Boolean(order.customerPreview?.url);
  const previewJustSent = Boolean(finalApprovalResult?.previewUrl);
  const latestNotification = finalApprovalResult?.notification ?? order.customerPreview?.notification ?? null;
  const notificationWasSent =
    Boolean(finalApprovalResult?.notification?.sent) ||
    order.customerPreview?.notification?.status === 'sent';
  const notificationSuppressed = Boolean(order.customerMessagesSuppressed || finalApprovalResult?.notification?.skipped || order.customerPreview?.notification?.status === 'suppressed');
  const notificationFailed = !notificationSuppressed && (
    Boolean(finalApprovalResult?.notification && !finalApprovalResult.notification.sent) ||
    order.customerPreview?.notification?.status === 'failed');
  const customerApprovalStatus = order.customerApprovalStatus ?? '';
  const orderStatus = order.status ?? '';
  const revisionCount = typeof order.revisionCount === 'number' ? order.revisionCount : 0;
  const customerApprovedPreview = customerApprovalStatus === 'approved';
  const customerApprovalStatusLabel =
    customerApprovalStatus === 'pending'
      ? notificationWasSent
        ? 'sent, awaiting customer'
        : hasExistingPreview || previewJustSent
          ? notificationSuppressed ? 'test preview ready, messages suppressed' : 'link created, notification not sent'
          : 'not sent'
      : customerApprovalStatus
        ? customerApprovalStatus.replace(/_/g, ' ')
        : 'not requested';
  const customerApprovalStatusClass =
    customerApprovalStatus === 'approved'
      ? 'bg-green-100 text-green-800'
      : customerApprovalStatus === 'revision_requested'
      ? 'bg-orange-100 text-orange-800'
      : customerApprovalStatus === 'pending' && notificationWasSent
      ? 'bg-purple-100 text-purple-800'
      : customerApprovalStatus === 'pending'
      ? 'bg-amber-100 text-amber-800'
      : 'bg-gray-100 text-gray-700';
  const approvalSendDisabled =
    Boolean(bookReviewOwnershipIssue(order)) || approvalRefreshRequired || finalApprovalIsLoading || ((previewJustSent || hasExistingPreview) && (notificationWasSent || notificationSuppressed));
  const approvalSendLabel = notificationSuppressed
    ? hasExistingPreview || previewJustSent ? 'Test Preview Ready' : 'Create Test Preview'
    : notificationFailed
    ? 'Retry Customer Notification'
    : finalApprovalIsLoading
    ? 'Sending for Customer Approval...'
    : previewJustSent && notificationWasSent
    ? 'Preview Sent'
    : hasExistingPreview && notificationWasSent
    ? 'Resend Customer Notification'
    : hasExistingPreview
    ? 'Send Customer Notification'
    : 'Send for Customer Approval';

  // Production handoff should follow explicit customer approval, not revision count.
  // A clean first-pass approval still needs a visible Send to Print action.
  const isGelatoBook = order.printProvider === 'gelato';
  const trimMm = order.bookContext?.printTrimMm;
  const printFormatLabel = isGelatoBook ? trimMm ? `${trimMm.w} × ${trimMm.h} mm Softcover` : 'See frozen print format' : '8.5\" × 8.5\" Softcover';
  const showPrintAction = isApproved && customerApprovedPreview;
  const existingGelato = order.printProvider === 'gelato' && Boolean(order.printSubmissionId);
  const printBookCount = String(order.lifecycle_status || '').toLowerCase() === 'recently_delivered' ? 1 : order.totalSiblings ?? 1;
  const printActionLabel = order.isWorkflowTest ? 'Prepare Print File' : order.printProvider === 'gelato'
    ? printBookCount > 1 ? `Create ${printBookCount} Held Gelato Drafts` : 'Create Held Gelato Draft'
    : printBookCount > 1 ? `Send ${printBookCount} Books to Print` : 'Send to Print';
  const actionCardTitle = existingGelato ? 'Review Gelato Submission' : showPrintAction ? printActionLabel : notificationSuppressed ? 'Create Test Preview' : 'Send for Customer Approval';
  const reviewPageContext = resolveReviewPageContext({
    bookId: order.bookContext?.bookId ?? order.project ?? null,
    formatId: order.bookContext?.formatId ?? null,
    isAmazonOrder:
      order.bookContext?.formatId === 'amazon' ||
      order.platform === 'amazon' ||
      Boolean(order.amazonOrderId),
  });
  const pagePlan =
    order.bookContext?.pagePlan?.length ? order.bookContext.pagePlan : reviewPageContext.pagePlan;
  const pagePlanByNumber = new Map(pagePlan.map((page) => [Number(page.index), page]));
  const pagePlanByLabel = new Map(
    pagePlan.map((page) => [normalizeManifestPageLabel(page.label) ?? page.label, page]),
  );
  const orderPathContext = resolveOrderPathContext(orderId, {
    bookId:
      order.bookContext?.bookId ??
      reviewPageContext.bookId ??
      order.project ??
      null,
    orderPrefix: order.bookContext?.orderPrefix ?? order.assetPrefix ?? null,
    pathLikes: [
      order.manifest2aUrl,
      order.manifest2bUrl,
      order.manifest3Url,
      order.finalBookUrl,
      order.finalCoverUrl,
    ],
  });
  const orderPrefix = orderPathContext.orderPrefix;
  const manifestContext = {
    bookId: orderPathContext.bookId,
    orderPrefix,
  };
  const resolvePageMeta = (pageNumber: number, pageLabel?: string | null) => {
    const normalizedLabel = normalizeManifestPageLabel(pageLabel);
    if (normalizedLabel && pagePlanByLabel.has(normalizedLabel)) {
      return pagePlanByLabel.get(normalizedLabel) ?? null;
    }

    return pagePlanByNumber.get(pageNumber) ?? null;
  };

  const pdfPath = `${orderPrefix}/complete_book_${orderId}.pdf`;
  const pdfUrl = `/api/pdf/${pdfPath}`;

  // Check if workflow 3 has completed
  // Workflow 3 is complete if manifest3Url exists or workflowStep is 'book_assembly_completed'
  const workflow3Completed = !!(
    order.manifest3Url ||
    order.workflowStep === 'book_assembly_completed'
  );

  // Track if images have been successfully loaded from manifest (stop polling once found)
  const imagesFoundRef = useRef(false);
  // Track last loaded pages data to prevent unnecessary re-renders
  const lastPagesDataRef = useRef<string>('');
  // Track if pages have been loaded (to prevent loading state during polling)
  const pagesLoadedRef = useRef(false);
  // Store loadPages function in ref so it can be called from handlePageReplace
  const loadPagesRef = useRef<((replacedPage?: string) => Promise<void>) | null>(null);
  // Track spreads length for keyboard navigation to avoid stale closures
  const spreadsLengthRef = useRef(0);
  useEffect(() => {
    setCopied(false);
  }, [previewUrl]);


  // Reset ref and spread index when orderId changes
  useEffect(() => {
    imagesFoundRef.current = false;
    lastPagesDataRef.current = '';
    pagesLoadedRef.current = false;
    spreadsLengthRef.current = 0;
    setCurrentSpreadIndex(0); // Always start at first spread when viewing a new order
  }, [orderId]);

  // Helper function to convert PDF to image using PDF.js
  // Use useCallback to prevent function recreation on every render
  const convertPdfToImage = useCallback(async (pdfUrl: string): Promise<string> => {
    if (typeof window === 'undefined') {
      throw new Error('PDF to image conversion requires a browser environment');
    }

    const attemptConversion = async (workerUrl?: string): Promise<string> => {
      const pdfjsLib = await loadPdfjs(workerUrl);
      const loadingTask = pdfjsLib.getDocument(pdfUrl);
      const pdf = await loadingTask.promise;
      const page = await pdf.getPage(1);
      
      const scale = 1.5;
      const viewport = page.getViewport({ scale });
      
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      if (!context) {
        throw new Error('Could not get canvas context');
      }
      
      canvas.height = viewport.height;
      canvas.width = viewport.width;
      
      await page
        .render({
        canvas: canvas,
        canvasContext: context,
          viewport,
        })
        .promise;
      
      return canvas.toDataURL('image/jpeg', 0.85);
    };
    
    try {
      console.log('[Pages] Converting PDF to image:', pdfUrl);
      const dataUrl = await attemptConversion();
      console.log('[Pages] ✓ PDF converted to image successfully');
      return dataUrl;
    } catch (error: any) {
      const errorMessage = error?.message || String(error);
      const isWorkerError =
        typeof window !== 'undefined' &&
        ['worker', 'Failed to fetch', 'NetworkError', '404'].some((fragment) =>
          errorMessage.includes(fragment)
        );
      
      if (isWorkerError) {
        const cdnUrl = `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
        console.warn('[Pages] Worker error detected, retrying with CDN worker:', cdnUrl);
        return attemptConversion(cdnUrl);
      }

      console.error('[Pages] Error converting PDF to image:', error);
      throw error;
    }
  }, []);

  // Load preview images from 3-manifest or construct directly from R2
  useEffect(() => {
    let isMounted = true;
    let inFlight = false;
    let reloadQueued = false;
    const replacementRevisions = new Map<string, number>();
    let intervalId: NodeJS.Timeout | null = null;

    const loadPages = async (replacedPage?: string, force = false) => {
      if (!isMounted) return;
      if (replacedPage) {
        const previous = replacementRevisions.get(replacedPage) ?? 0;
        replacementRevisions.set(replacedPage, Math.max(Date.now(), previous + 1));
      }
      if (inFlight) {
        if (replacedPage) reloadQueued = true;
        return;
      }

      // Once pages are ready, reload only after an explicit replacement.
      if (imagesFoundRef.current && !replacedPage && !force) {
        console.log('[Pages] Images already found, skipping reload');
        // Make sure loading state is false if we're skipping
        setLoadingPages(false);
        return;
      }

      inFlight = true;
      const loadedRevisions = new Map(replacementRevisions);
      if (!pagesLoadedRef.current) setLoadingPages(true);
      setPagesError(null);

      try {
        // Try 3-manifest first (has preview images with correct URLs)
        const manifest3Key = `${orderPrefix}/manifests/3-manifest.json`;
        // Add cache-busting to ensure we get the latest manifest after image replacements
        const cacheBuster = `?v=${Date.now()}`;
        const manifest3Url = `/api/manifests/${manifest3Key}${cacheBuster}`; // Use relative URL with cache-busting
        
        let pageData: PageData[] = [];
        let foundInManifest = false;
        let manifest3: any = null; // Store at function scope for reuse
        
        try {
          console.log('[Pages] Fetching manifest from:', manifest3Url);
          const manifest3Res = await fetch(manifest3Url, {
            cache: 'no-store', // Ensure we don't use cached manifest
          });
          
          if (manifest3Res.ok) {
            const manifest3Raw = await manifest3Res.json();
            
            console.log('[Pages] Raw manifest response type:', Array.isArray(manifest3Raw) ? 'array' : 'object');
            console.log('[Pages] Raw manifest keys (first 20):', manifest3Raw ? Object.keys(manifest3Raw).slice(0, 20) : 'null');
            
            // Handle array response (manifest might be wrapped in array)
            // If array, unwrap it - the first element should have the data
            manifest3 = Array.isArray(manifest3Raw) ? manifest3Raw[0] : manifest3Raw;
            
            // If the unwrapped object has a nested 'manifest' property, use that instead
            // This handles cases where the structure is: [{ manifest: {...}, pagePreviewImages: [...] }]
            if (manifest3?.manifest && typeof manifest3.manifest === 'object') {
              // Merge manifest properties with top-level properties (pagePreviewImages might be at top level)
              manifest3 = {
                ...manifest3.manifest,
                // Preserve top-level properties that might not be in manifest
                pagePreviewImages: manifest3.pagePreviewImages || manifest3.manifest.pagePreviewImages,
                orderId: manifest3.orderId,
                characterHash: manifest3.characterHash || manifest3.manifest.characterHash,
              };
            }
            
            console.log('[Pages] Processed manifest type:', Array.isArray(manifest3Raw) ? 'array[0]' : 'object');
            console.log('[Pages] Processed manifest keys (first 20):', manifest3 ? Object.keys(manifest3).slice(0, 20) : 'null');
            
            // Check multiple possible locations for pagePreviewImages
            // Try top-level first (most common), then nested in manifest, then bookAssembly
            let previewImages = manifest3?.pagePreviewImages 
              || manifest3?.manifest?.pagePreviewImages
              || manifest3?.bookAssembly?.pagePreviewImages 
              || [];
            
            // Fallback: Build from pngGeneration.pages (R2 keys stored as strings: pages.p01 = "r2/key/path")
            if (!previewImages || previewImages.length === 0) {
              const pagesObj = manifest3?.pngGeneration?.pages 
                || manifest3?.manifest?.pngGeneration?.pages 
                || {};
              
              if (pagesObj && typeof pagesObj === 'object' && Object.keys(pagesObj).length > 0) {
                console.log('[Pages] Building pagePreviewImages from pngGeneration.pages');
                const allEntries = Object.entries(pagesObj).map(([key, r2Key]: [string, any]) => {
                  const pageLabel = normalizeManifestPageLabel(key) || String(key).trim();
                  const pageMeta =
                    pagePlanByLabel.get(pageLabel) ||
                    resolvePageMeta(Number.parseInt(pageLabel.replace(/^p/i, ''), 10), pageLabel);
                  const parsedPageNumber = Number.parseInt(pageLabel.replace(/^p/i, ''), 10);
                  const pageNumber =
                    pageMeta?.index ??
                    (Number.isFinite(parsedPageNumber) ? parsedPageNumber : 0);

                  return {
                    pageNumber,
                    pageLabel,
                    pageType: pageMeta?.type,
                    storyPageNumber: pageMeta?.storyPageNumber ?? null,
                    originalKey: key,
                    r2Key: typeof r2Key === 'string' ? r2Key : null,
                    imageUrl: typeof r2Key === 'string' ? `/api/assets/${r2Key}` : null,
                    filename: null,
                  };
                });
                
                const pageMap = new Map<string, any>();
                for (const img of allEntries) {
                  if (!img.r2Key && !img.imageUrl) {
                    continue;
                  }

                  const dedupeKey = img.pageLabel;
                  const existing = pageMap.get(dedupeKey);
                  if (
                    !existing ||
                    String(img.originalKey).endsWith('_dedication')
                  ) {
                    pageMap.set(dedupeKey, img);
                  }
                }
                
                previewImages = Array.from(pageMap.values());
                console.log(`[Pages] Built ${previewImages.length} pages from pngGeneration.pages (after deduplication)`);
              }
            }
            
            // Fallback: Build from pngGeneration.storyImages if pagePreviewImages still doesn't exist
            if (!previewImages || previewImages.length === 0) {
              const storyImages = manifest3?.pngGeneration?.storyImages 
                || manifest3?.manifest?.pngGeneration?.storyImages 
                || [];
              if (storyImages && storyImages.length > 0) {
                console.log('[Pages] Building pagePreviewImages from pngGeneration.storyImages');
                previewImages = storyImages.map((img: any) => {
                  const pageNumber = Number(img.pageNumber || 0);
                  const pageMeta = resolvePageMeta(
                    pageNumber,
                    normalizeManifestPageLabel(img.pageLabel),
                  );
                  return {
                    pageNumber,
                    pageLabel:
                      normalizeManifestPageLabel(img.pageLabel) ||
                      pageMeta?.label ||
                      `p${String(pageNumber).padStart(2, '0')}`,
                    pageType: pageMeta?.type,
                    storyPageNumber: pageMeta?.storyPageNumber ?? null,
                    r2Key: img.r2Key || null,
                    imageUrl: img.imageUrl || null,
                    filename: img.filename || null,
                  };
                });
              }
            }
            
            // Get Cloudflare Images data from pagesWithCloudflare if available
            const pagesWithCloudflare = manifest3?.manifest?.pngGeneration?.pagesWithCloudflare 
              || manifest3?.pngGeneration?.pagesWithCloudflare 
              || {};
            
            // Debug: Log Cloudflare Images data location
            console.log('[Pages] Cloudflare Images check:', {
              hasManifestNested: !!manifest3?.manifest?.pngGeneration?.pagesWithCloudflare,
              hasPngGenTopLevel: !!manifest3?.pngGeneration?.pagesWithCloudflare,
              pagesWithCloudflareKeys: Object.keys(pagesWithCloudflare),
              pagesWithCloudflareCount: Object.keys(pagesWithCloudflare).length,
              samplePage: pagesWithCloudflare['p01'] || pagesWithCloudflare['p00_dedication'] || null
            });
            
            console.log('[Pages] Manifest check:', {
              isArray: Array.isArray(manifest3Raw),
              hasPagePreviewImages: !!manifest3?.pagePreviewImages,
              hasManifestPagePreviewImages: !!manifest3?.manifest?.pagePreviewImages,
              hasBookAssemblyPagePreviewImages: !!manifest3?.bookAssembly?.pagePreviewImages,
              hasPngGenerationStoryImages: !!(manifest3?.pngGeneration?.storyImages || manifest3?.manifest?.pngGeneration?.storyImages),
              previewImagesCount: previewImages.length,
              pagesWithCloudflareCount: Object.keys(pagesWithCloudflare).length,
              manifestStructure: Object.keys(manifest3 || {}).slice(0, 10),
              samplePagePreviewImage: previewImages[0] || null
            });
            
            // Debug: Log the actual manifest structure if pagePreviewImages is not found
            if (!previewImages || previewImages.length === 0) {
              console.warn('[Pages] ⚠️ pagePreviewImages not found in manifest. Available keys:', {
                topLevel: Object.keys(manifest3 || {}),
                manifestKeys: manifest3?.manifest ? Object.keys(manifest3.manifest) : null,
                pngGenKeys: manifest3?.pngGeneration ? Object.keys(manifest3.pngGeneration) : null,
                manifestPngGenKeys: manifest3?.manifest?.pngGeneration ? Object.keys(manifest3.manifest.pngGeneration) : null
              });
              
              // Log what's actually in pngGeneration
              if (manifest3?.pngGeneration) {
                console.log('[Pages] pngGeneration structure:', {
                  keys: Object.keys(manifest3.pngGeneration),
                  pages: manifest3.pngGeneration.pages ? Object.keys(manifest3.pngGeneration.pages).slice(0, 5) : null,
                  storyImages: manifest3.pngGeneration.storyImages ? `Array(${manifest3.pngGeneration.storyImages.length})` : null,
                  pagesWithCloudflare: manifest3.pngGeneration.pagesWithCloudflare ? Object.keys(manifest3.pngGeneration.pagesWithCloudflare).slice(0, 5) : null
                });
              }
              
              // Check if top-level 'pages' contains the data
              if (manifest3?.pages) {
                console.log('[Pages] Top-level pages structure:', {
                  type: Array.isArray(manifest3.pages) ? 'array' : typeof manifest3.pages,
                  keys: typeof manifest3.pages === 'object' && !Array.isArray(manifest3.pages) ? Object.keys(manifest3.pages).slice(0, 10) : null,
                  length: Array.isArray(manifest3.pages) ? manifest3.pages.length : null
                });
              }
            }
            
            if (previewImages && Array.isArray(previewImages) && previewImages.length > 0) {
              foundInManifest = true;
              pageData = previewImages
                .sort((a: any, b: any) => a.pageNumber - b.pageNumber)
                .map((img: any) => {
                  const pageNum = Number(img.pageNumber || 0);
                  const pageMeta = resolvePageMeta(
                    pageNum,
                    normalizeManifestPageLabel(img.pageLabel || img.originalKey || img.label),
                  );
                  const pageLabel =
                    normalizeManifestPageLabel(img.pageLabel || img.originalKey || img.label) ||
                    pageMeta?.label ||
                    `p${String(pageNum).padStart(2, '0')}`;
                  const cloudflareKeys =
                    pageLabel === 'p00' ? ['p00', 'p00_dedication'] : [pageLabel];
                  
                  const cfData = cloudflareKeys
                    .map((key) => pagesWithCloudflare[key] || null)
                    .find(Boolean);
                  const cloudflareImageUrl = img.cloudflareImageUrl || cfData?.cloudflareImageUrl || null;
                  const cloudflareImageId = img.cloudflareImageId || cfData?.cloudflareImageId || null;
                  
                  const storedUrl = typeof img.imageUrl === 'string' ? img.imageUrl : '';
                  const r2Key = img.r2Key ||
                    storedUrl.match(/\/api\/assets\/([^?#]+)/)?.[1] ||
                    `${orderPrefix}/preview-images/${pageLabel}.png`;
                  const originalUrl = `/api/assets/${r2Key}`;
                  const sources = reviewImageSources(cloudflareImageUrl || storedUrl, originalUrl);
                  return {
                    pageNumber: pageNum,
                    pageLabel,
                    pageType: pageMeta?.type,
                    storyPageNumber: pageMeta?.storyPageNumber ?? null,
                    previewImageUrl: sources[0],
                    reviewImageSources: sources,
                    cloudflareImageId: cloudflareImageId || undefined,
                    r2Key: r2Key || undefined
                  };
                });
              
              console.log('[Pages] ✓ Loaded preview images from 3-manifest:', pageData.length);
              console.log('[Pages] First page URL:', pageData[0]?.previewImageUrl);
              
              const firstPlannedPage = pagePlan[0];
              if (
                firstPlannedPage &&
                !pageData.some((page) => page.pageLabel === firstPlannedPage.label)
              ) {
                console.log(
                  '[Pages] First planned page missing from manifest, adding fallback preview entry:',
                  firstPlannedPage.label,
                );
                const fallbackR2Key = `${orderPrefix}/preview-images/${firstPlannedPage.label}.png`;
                pageData = [
                  {
                    pageNumber: firstPlannedPage.index,
                    pageLabel: firstPlannedPage.label,
                    pageType: firstPlannedPage.type,
                    storyPageNumber: firstPlannedPage.storyPageNumber,
                    previewImageUrl: `/api/assets/${fallbackR2Key}`,
                    r2Key: fallbackR2Key,
                  },
                  ...pageData,
                ];
              }
            }
          }
        } catch (e) {
          console.log('[Pages] 3-manifest fetch error:', e);
        }
        
        // Fallback: Construct image URLs directly from R2 path pattern
        // This means images aren't in manifest yet (workflow 3 hasn't completed)
        if (pageData.length === 0) {
          console.warn('[Pages] ⚠️ No pagePreviewImages found in manifest, using fallback R2 path pattern');
          console.warn('[Pages] This means either: 1) Workflow 3 hasn\'t completed, or 2) Manifest structure is unexpected');
          pageData = pagePlan.map((page) => {
            const r2Key = `${orderPrefix}/preview-images/${page.label}.png`;
            return {
              pageNumber: page.index,
              pageLabel: page.label,
              pageType: page.type,
              storyPageNumber: page.storyPageNumber,
              previewImageUrl: `/api/assets/${r2Key}`,
              r2Key,
            };
          });
          console.log('[Pages] Fallback: Constructed', pageData.length, 'page URLs using the resolved page labels.');
        } else {
          // Images found in manifest - clear fallback flag
          console.log('[Pages] ✓ Successfully loaded', pageData.length, 'pages from manifest');
        }
        
        if (!isMounted) return;
        
        // Extract cover PNG from manifest we already loaded (reuse manifest3 from pages loading above)
        // Cover PDF is now generated in W4, not available at preview time - use PNG from W3 manifest
        // W3 structure: cover is in an array with pageNumber: -1, pageType: "cover-spread"
        let coverPreview: unknown;
        let coverR2Key = `${orderPrefix}/preview-images/cover-spread.png`;
        
        // Extract cover from manifest3 if we have it (from pages loading above)
        if (manifest3) {
          const pngGen = manifest3?.pngGeneration || manifest3?.manifest?.pngGeneration || {};

          // Log the full manifest structure to understand where cover-spread might be
          console.log('[Cover] Extracting cover from manifest3:', {
            hasManifest3: !!manifest3,
            hasPngGen: !!pngGen,
            // W3 ACTUAL STRUCTURE (top-level fields):
            pngGenCoverCloudflareImageUrl: !!pngGen.coverCloudflareImageUrl,
            pngGenCoverCloudflareImageId: !!pngGen.coverCloudflareImageId,
            pngGenCoverSpreadImage: !!pngGen.coverSpreadImage,
            coverSpreadImageType: typeof pngGen.coverSpreadImage,
            coverSpreadImageValue: typeof pngGen.coverSpreadImage === 'string' ? pngGen.coverSpreadImage.substring(0, 80) : pngGen.coverSpreadImage,
            // Also check top-level (in case manifest structure is different)
            topLevelCoverCloudflare: !!manifest3?.coverCloudflareImageUrl,
            topLevelCoverPngR2Key: !!manifest3?.coverPngR2Key,
            // Check manifest keys
            manifest3TopLevelKeys: manifest3 ? Object.keys(manifest3).slice(0, 20) : [],
            pngGenKeys: pngGen ? Object.keys(pngGen).slice(0, 20) : []
          });
          
          // Also check if manifest3 itself is an array (might be wrapped)
          if (Array.isArray(manifest3)) {
            console.log('[Cover] ⚠️ manifest3 is an array, checking first element for cover-spread');
            const firstElement = manifest3[0];
            if (firstElement && Array.isArray(firstElement)) {
              console.log('[Cover] First element is also an array, checking for cover-spread entries');
              const coverInArray = firstElement.find((entry: any) => 
                entry?.pageNumber === -1 && entry?.pageType === 'cover-spread'
              );
              if (coverInArray) {
                console.log('[Cover] ✅ Found cover-spread in nested array structure');
              }
            }
          }
          
          // Priority 1: W3 ACTUAL STRUCTURE - Check top-level Cloudflare Images URL
          // W3 stores cover as: pngGeneration.coverCloudflareImageUrl (top-level field)
          // This is the PRIMARY source for cover Cloudflare Images URL
          let coverSpreadEntry = null;
          let coverSpreadLocation = null;
          
          // Check W3 structure: pngGeneration.coverCloudflareImageUrl (direct field)
          // NEW MANIFEST STRUCTURE: coverCloudflareImageUrl is stored directly in pngGeneration
          if (pngGen.coverCloudflareImageUrl) {
            // W3 stores cover Cloudflare URL directly, not in an array
            // Ensure URL has variant (add /public if missing)
            let coverUrl = pngGen.coverCloudflareImageUrl;
            if (coverUrl && !coverUrl.includes('/public') && !coverUrl.includes('/backend')) {
              coverUrl = coverUrl.endsWith('/') ? coverUrl + 'public' : coverUrl + '/public';
            }
            
            coverSpreadEntry = {
              cloudflareImageUrl: coverUrl,
              cloudflareImageId: pngGen.coverCloudflareImageId || null,
              pageNumber: -1, // Implicit for cover
              pageType: 'cover-spread'
            };
            coverSpreadLocation = 'pngGeneration.coverCloudflareImageUrl';
            console.log('[Cover] ✅ Found cover Cloudflare URL in W3 structure (pngGeneration.coverCloudflareImageUrl):', coverUrl.substring(0, 100) + '...');
          }
          
          // Also check top-level manifest3.coverCloudflareImageUrl (in case structure is different)
          if (!coverSpreadEntry && manifest3.coverCloudflareImageUrl) {
            coverSpreadEntry = {
              cloudflareImageUrl: manifest3.coverCloudflareImageUrl,
              cloudflareImageId: manifest3.coverCloudflareImageId || null,
              pageNumber: -1,
              pageType: 'cover-spread'
            };
            coverSpreadLocation = 'manifest3.coverCloudflareImageUrl';
            console.log('[Cover] ✅ Found cover Cloudflare URL at top-level (manifest3.coverCloudflareImageUrl)');
          }
          
          // Priority 2: Look for cover-spread in array structures (legacy/alternative formats)
          // Check multiple possible locations for array-based entries:
          // 1. pngGeneration.coverSpread array
          // 2. pngGeneration.pages array
          // 3. Top-level coverSpread array
          // 4. Top-level pages array
          
          // Check pngGeneration.coverSpread array
          if (Array.isArray(pngGen.coverSpread)) {
            console.log('[Cover] Checking pngGeneration.coverSpread array, length:', pngGen.coverSpread.length);
            coverSpreadEntry = pngGen.coverSpread.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'pngGeneration.coverSpread';
              }
              return matches;
            });
            if (!coverSpreadEntry && pngGen.coverSpread.length > 0) {
              console.log('[Cover] pngGeneration.coverSpread entries:', pngGen.coverSpread.map((e: any) => ({
                pageNumber: e?.pageNumber,
                pageType: e?.pageType,
                hasCloudflareUrl: !!e?.cloudflareImageUrl
              })));
            }
          }
          // Check pngGeneration.pages array
          if (!coverSpreadEntry && Array.isArray(pngGen.pages)) {
            console.log('[Cover] Checking pngGeneration.pages array, length:', pngGen.pages.length);
            coverSpreadEntry = pngGen.pages.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'pngGeneration.pages';
              }
              return matches;
            });
          }
          // Check top-level coverSpread array
          if (!coverSpreadEntry && Array.isArray(manifest3.coverSpread)) {
            console.log('[Cover] Checking top-level coverSpread array, length:', manifest3.coverSpread.length);
            coverSpreadEntry = manifest3.coverSpread.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'manifest3.coverSpread';
              }
              return matches;
            });
          }
          // Check top-level pages array
          if (!coverSpreadEntry && Array.isArray(manifest3.pages)) {
            console.log('[Cover] Checking top-level pages array, length:', manifest3.pages.length);
            coverSpreadEntry = manifest3.pages.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'manifest3.pages';
              }
              return matches;
            });
          }
          
          // Check pngGeneration.storyImages array (cover might be mixed in)
          if (!coverSpreadEntry && Array.isArray(pngGen.storyImages)) {
            console.log('[Cover] Checking pngGeneration.storyImages array, length:', pngGen.storyImages.length);
            coverSpreadEntry = pngGen.storyImages.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'pngGeneration.storyImages';
              }
              return matches;
            });
          }
          
          // Check pngGeneration.coverSpreadImages array
          if (!coverSpreadEntry && Array.isArray(pngGen.coverSpreadImages)) {
            console.log('[Cover] Checking pngGeneration.coverSpreadImages array, length:', pngGen.coverSpreadImages.length);
            coverSpreadEntry = pngGen.coverSpreadImages.find((entry: any) => {
              const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
              if (matches) {
                coverSpreadLocation = 'pngGeneration.coverSpreadImages';
              }
              return matches;
                  });
          }
          
          // Check pagesWithCloudflare object for cover-spread entry
          // pagesWithCloudflare is an object mapping keys to Cloudflare data
          // Cover might be stored with key like 'cover-spread', 'coverSpread', 'cover_spread', etc.
          if (!coverSpreadEntry && pngGen.pagesWithCloudflare && typeof pngGen.pagesWithCloudflare === 'object') {
            console.log('[Cover] Checking pagesWithCloudflare object for cover keys');
            const coverKeys = ['cover-spread', 'coverSpread', 'cover_spread', 'cover', 'p-1', 'p_cover'];
            for (const key of coverKeys) {
              const entry = pngGen.pagesWithCloudflare[key];
              if (entry && (entry.pageNumber === -1 || entry.pageType === 'cover-spread')) {
                coverSpreadEntry = entry;
                coverSpreadLocation = `pngGeneration.pagesWithCloudflare.${key}`;
                console.log('[Cover] ✅ Found cover-spread in pagesWithCloudflare with key:', key);
                break;
              }
            }
            // Also check all keys in pagesWithCloudflare for entries with pageNumber: -1
            if (!coverSpreadEntry) {
              for (const [key, entry] of Object.entries(pngGen.pagesWithCloudflare)) {
                if (entry && typeof entry === 'object' && (entry as any).pageNumber === -1) {
                  coverSpreadEntry = entry as any;
                  coverSpreadLocation = `pngGeneration.pagesWithCloudflare.${key}`;
                  console.log('[Cover] ✅ Found cover-spread in pagesWithCloudflare with key:', key);
                  break;
                }
              }
            }
          }
          
          // Check if manifest3.manifest exists and has arrays
          if (!coverSpreadEntry && manifest3?.manifest) {
            const nestedManifest = manifest3.manifest;
            if (Array.isArray(nestedManifest.coverSpread)) {
              console.log('[Cover] Checking manifest3.manifest.coverSpread array');
              coverSpreadEntry = nestedManifest.coverSpread.find((entry: any) => {
                const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
                if (matches) {
                  coverSpreadLocation = 'manifest3.manifest.coverSpread';
                }
                return matches;
              });
            }
            if (!coverSpreadEntry && Array.isArray(nestedManifest.pages)) {
              console.log('[Cover] Checking manifest3.manifest.pages array');
              coverSpreadEntry = nestedManifest.pages.find((entry: any) => {
                const matches = entry?.pageNumber === -1 && entry?.pageType === 'cover-spread';
                if (matches) {
                  coverSpreadLocation = 'manifest3.manifest.pages';
                }
                return matches;
              });
            }
          }
          
          if (coverSpreadEntry) {
            console.log('[Cover] ✅ Found cover-spread entry in', coverSpreadLocation, ':', {
              pageNumber: coverSpreadEntry.pageNumber,
              pageType: coverSpreadEntry.pageType,
              hasCloudflareImageUrl: !!coverSpreadEntry.cloudflareImageUrl,
              cloudflareImageUrl: coverSpreadEntry.cloudflareImageUrl?.substring(0, 80) + '...',
              cloudflareImageId: coverSpreadEntry.cloudflareImageId
            });
          } else {
            console.warn('[Cover] ⚠️ No cover-spread entry found (pageNumber: -1, pageType: "cover-spread") in any checked location');
          }
          
          const preview = coverSpreadEntry?.cloudflareImageUrl ||
            manifest3.coverCloudflareImageUrl || pngGen.coverCloudflareImageUrl;
          const normalizedPreview = reviewImageSources(preview, '')[0];
          if (normalizedPreview !== pageData[0]?.previewImageUrl) coverPreview = normalizedPreview;
          coverR2Key = coverSpreadEntry?.r2Key || manifest3.coverPngR2Key ||
            (typeof pngGen.coverSpreadImage === 'string' ? pngGen.coverSpreadImage : pngGen.coverSpreadImage?.r2Key) ||
            coverR2Key;
        }

        for (const page of pageData) {
          const revision = loadedRevisions.get(page.pageLabel);
          if (!revision) continue;
          const sources = (page.reviewImageSources ?? [page.previewImageUrl]).map(source =>
            source.startsWith('/api/assets/') ? `${source}?v=${revision}` : source);
          page.reviewImageSources = sources;
          page.previewImageUrl = sources[0];
        }
        const currentPagesData = JSON.stringify(pageData);
        const pagesChanged = currentPagesData !== lastPagesDataRef.current;
        const isInitialLoad = lastPagesDataRef.current === '';
        const coverSources = reviewImageSources(coverPreview, `/api/assets/${coverR2Key}`);
        const newSpreads = createSpreads(pageData, coverSources);
        
        console.log('[Pages] createSpreads returned:', {
          spreadsCount: newSpreads.length,
          firstSpread: newSpreads[0] ? {
            spreadNumber: newSpreads[0].spreadNumber,
            hasLeft: !!newSpreads[0].leftPage,
            hasRight: !!newSpreads[0].rightPage,
            isCover: newSpreads[0].isCover,
            hasCoverData: !!newSpreads[0].coverData,
            coverDataIsFrontCover: newSpreads[0].coverData?.isFrontCover,
            coverSourceCount: newSpreads[0].coverData?.sources.length
          } : null,
          lastSpread: newSpreads[newSpreads.length - 1] ? {
            spreadNumber: newSpreads[newSpreads.length - 1].spreadNumber,
            isBackCover: newSpreads[newSpreads.length - 1].isBackCover,
            hasCoverData: !!newSpreads[newSpreads.length - 1].coverData,
            coverDataIsBackCover: newSpreads[newSpreads.length - 1].coverData?.isBackCover
          } : null
        });
        
        // Extract flagged pages from manifest (reuse manifest3 from earlier)
        let flaggedPagesSet = new Set<string>();
        if (manifest3) {
          try {
            // Check for flagged pages in pagesMetadata
            const pagesMetadata = manifest3?.pngGeneration?.pagesMetadata 
              || manifest3?.manifest?.pngGeneration?.pagesMetadata 
              || {};
            
            // Build set of flagged page IDs (e.g., "p01", "p02")
            // Also populate manuallyFlaggedRef to restore persisted flags
            Object.keys(pagesMetadata).forEach((pageKey) => {
              const metadata = pagesMetadata[pageKey];
              const normalizedPageKey =
                normalizeManifestPageLabel(pageKey) || String(pageKey);
              if (metadata?.isFlagged || metadata?.needsReview) {
                flaggedPagesSet.add(normalizedPageKey);
                // Populate manuallyFlaggedRef to restore flags that were persisted to manifest
                // Only add if not already in manuallyUnflaggedRef (user explicitly unflagged it)
                if (!manuallyUnflaggedRef.current.has(normalizedPageKey)) {
                  manuallyFlaggedRef.current.add(normalizedPageKey);
                }
              }
            });
            
            console.log('[Pages] Found flagged pages:', Array.from(flaggedPagesSet));
          } catch (e) {
            console.log('[Pages] Could not extract flagged pages from manifest:', e);
          }
        }
        
        // Only update pages state if pages actually changed
        if (pagesChanged || isInitialLoad) {
          // Update pages first
          setPages(pageData);
          
          // Transform pages to assets for AssetGrid
          const assets = transformPagesToAssets(pageData, flaggedPagesSet);
          setPageAssets(assets);
          console.log('[Pages] Transformed', pageData.length, 'pages to', assets.length, 'assets');
          
          // Mark pages as loaded to prevent loading state during polling
          if (pageData.length > 0) {
            pagesLoadedRef.current = true;
          }
          
          // Store the current pages data to prevent re-renders
          lastPagesDataRef.current = currentPagesData;
          
          // Always start at the first spread (index 0) when pages are first loaded
          // This ensures we start with the first available page, not blank placeholders
          if (isInitialLoad) {
            // First time loading pages - always start at first spread
            setCurrentSpreadIndex(0);
          } else {
            // Refreshing pages - preserve current spread index, but clamp to valid range
            const maxIndex = newSpreads.length > 0 ? newSpreads.length - 1 : 0;
            setCurrentSpreadIndex((prevIndex) => Math.min(prevIndex, maxIndex));
          }
          
          // Only set loading to false when pages actually change
          // This prevents the loading state from being reset when cover loads separately
          setLoadingPages(false);
        } else {
          // Even if pages haven't changed, update assets if flagged state might have changed
          const assets = transformPagesToAssets(pageData, flaggedPagesSet);
          setPageAssets(assets);
        }
        
        // Always update spreads (even if pages haven't changed, cover might have)
        // This ensures spreads are always in sync with current data
        setSpreads(newSpreads);
        spreadsLengthRef.current = newSpreads.length;
        
        console.log('[Pages] Created spreads:', {
          totalSpreads: newSpreads.length,
          spreadsWithPages: newSpreads.filter(s => s.leftPage || s.rightPage).length,
          firstSpread: newSpreads[0] ? {
            hasLeft: !!newSpreads[0].leftPage,
            hasRight: !!newSpreads[0].rightPage,
            isCover: newSpreads[0].isCover,
            leftPageNumber: newSpreads[0].leftPage?.pageNumber,
            rightPageNumber: newSpreads[0].rightPage?.pageNumber,
            leftPageUrl: newSpreads[0].leftPage?.previewImageUrl?.substring(0, 60),
            rightPageUrl: newSpreads[0].rightPage?.previewImageUrl?.substring(0, 60),
          } : null
        });
        
        // If we found images in the manifest, stop polling
        if (foundInManifest && pageData.length > 0) {
          imagesFoundRef.current = true;
          if (intervalId) {
            clearInterval(intervalId);
            intervalId = null;
            console.log('[Pages] Images found in manifest, stopping auto-refresh');
          }
        }
        
        // Check if PDF exists for download (suppress 404 errors - they're expected if PDF doesn't exist yet)
        try {
          // Try JSON endpoint first (more reliable, returns error message if PDF doesn't exist)
          const jsonRes = await fetch(`${pdfUrl}?format=json`, { 
            method: 'GET',
            // Suppress console errors for 404s
            signal: AbortSignal.timeout(5000)
          }).catch(() => null);
          
          if (jsonRes?.ok) {
              const data = await jsonRes.json();
              setPdfAsset(prev => ({
                ...prev,
                url: data.signedUrl || pdfUrl,
                exists: true,
                loading: false,
                error: null
              }));
            } else {
            // PDF doesn't exist yet - silently set as missing (no error message needed)
            setPdfAsset(prev => ({
              ...prev,
              exists: false,
              loading: false,
              error: null // Don't show error - PDF just hasn't been generated yet
            }));
          }
        } catch (e: any) {
          // Silently handle errors - PDF just doesn't exist yet
          setPdfAsset(prev => ({
            ...prev,
            exists: false,
            loading: false,
            error: null
          }));
        }
      } catch (error: any) {
        if (!isMounted) return;
        console.error('[Pages] Error loading pages:', error);
        setPagesError(error?.message || 'Failed to load pages');
        setLoadingPages(false);
      } finally {
        inFlight = false;
        if (reloadQueued && isMounted) {
          reloadQueued = false;
          void loadPages(undefined, true);
        }
      }
    };

    // Store loadPages in ref so it can be called from outside useEffect
    loadPagesRef.current = loadPages;

    loadPages();

    // Start polling - will stop automatically once images are found
    // Only poll if images haven't been found yet
    if (!imagesFoundRef.current) {
      intervalId = setInterval(() => {
        // Double-check ref before polling
        if (!imagesFoundRef.current && isMounted) {
          loadPages();
        } else if (intervalId) {
          clearInterval(intervalId);
          intervalId = null;
        }
      }, 10000);
    }

    return () => {
      isMounted = false;
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };
  }, [orderId, pdfUrl]);

  // Transform PageData to Asset format for AssetGrid
  const transformPagesToAssets = useCallback((pagesData: PageData[], flaggedPages: Set<string> = new Set()): Asset[] => {
    return pagesData.map((page) => {
      const pageNum = page.pageNumber;
      const assetId = page.pageLabel;
      // Check if user has manually unflagged or flagged this page - respect those decisions
      const isManuallyUnflagged = manuallyUnflaggedRef.current.has(assetId);
      const isManuallyFlagged = manuallyFlaggedRef.current.has(assetId);
      
      // Set isFlagged based on manual flags or manifest flags
      // Priority: manually flagged > manually unflagged > manifest flags
      const shouldBeFlagged = isManuallyFlagged || (!isManuallyUnflagged && flaggedPages.has(assetId));
      
      return {
        id: assetId,
        name: getPageTitle(page),
        url: page.previewImageUrl,
        reviewImageSources: page.reviewImageSources ?? [page.previewImageUrl],
        isFlagged: shouldBeFlagged,
        hasTransparentBackground: false,
        isMissing: false,
        pageNumber: pageNum,
        r2Key: page.r2Key
      };
    });
  }, []);

  // Handler for downloading individual page images
  const handlePageDownload = async (assetId: string) => {
    try {
      // Extract page number from assetId (e.g., "p01" -> 1)
      const match = assetId.match(/p(\d+)/);
      if (!match) {
        console.error('[PostPdfStage] Could not determine pageNumber for:', assetId);
        alert('Invalid asset ID');
        return;
      }

      const pageNumber = parseInt(match[1], 10);
      const page = pages.find(p => p.pageNumber === pageNumber);
      
      if (!page) {
        console.error('[PostPdfStage] Page not found:', assetId);
        alert('Page not found');
        return;
      }

      // Always use R2 URL for download (not Cloudflare Images WebP)
      // Construct R2 URL from r2Key, or fallback to constructing from page number
      let imageUrl: string;
      if (page.r2Key) {
        imageUrl = `/api/assets/${page.r2Key}`;
      } else {
        const pageKey = page.pageLabel || `p${String(pageNumber).padStart(2, '0')}`;
        const r2Key = `${orderPrefix}/preview-images/${pageKey}.png`;
        imageUrl = `/api/assets/${r2Key}`;
      }

      console.log('[PostPdfStage] Downloading from URL:', imageUrl);

      // Fetch the image as a blob to ensure proper download
      // Use cache-busting to ensure we get the latest version
      const cacheBuster = `?t=${Date.now()}`;
      const fullUrl = imageUrl.includes('?') ? `${imageUrl}&t=${Date.now()}` : `${imageUrl}${cacheBuster}`;
      
      const response = await fetch(fullUrl, {
        method: 'GET',
        // Ensure we get the full response, not a partial one
        cache: 'no-store',
      });
      
      if (!response.ok) {
        const errorText = await response.text().catch(() => 'Unknown error');
        console.error('[PostPdfStage] Fetch failed:', response.status, errorText);
        throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}`);
      }
      
      // Check content length to ensure we're getting the full file
      const contentLength = response.headers.get('content-length');
      console.log('[PostPdfStage] Response headers:', {
        contentType: response.headers.get('content-type'),
        contentLength,
        status: response.status
      });
      
      // Read the full response as array buffer first to ensure completeness
      const arrayBuffer = await response.arrayBuffer();
      console.log('[PostPdfStage] Downloaded arrayBuffer size:', arrayBuffer.byteLength, 'bytes');
      
      if (contentLength && arrayBuffer.byteLength !== parseInt(contentLength, 10)) {
        console.warn('[PostPdfStage] Content length mismatch:', {
          expected: contentLength,
          actual: arrayBuffer.byteLength
        });
      }
      
      // Create blob from the complete array buffer
      const blob = new Blob([arrayBuffer], { type: response.headers.get('content-type') || 'image/png' });
      const blobUrl = URL.createObjectURL(blob);
      
      // Trigger download by creating a temporary link
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = `${assetId}.png`;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      
      // Clean up after a short delay to ensure download starts
      setTimeout(() => {
        document.body.removeChild(link);
        URL.revokeObjectURL(blobUrl);
      }, 100);
      
      console.log('[PostPdfStage] Download initiated successfully');
    } catch (error: any) {
      console.error('[PostPdfStage] Download failed:', error);
      alert(`Failed to download page image: ${error.message || 'Unknown error'}`);
    }
  };

  // Handler for replacing individual page images
  const handlePageReplace = async (assetId: string, file: File) => {
    console.log('[PostPdfStage] handlePageReplace called with assetId:', assetId, 'file:', {
      name: file.name,
      size: file.size,
      type: file.type
    });
    
    setIsReplacing(assetId);
    
    try {
      // Extract page number from assetId (e.g., "p01" -> 1)
      const match = assetId.match(/p(\d+)/);
      if (!match) {
        console.error('[PostPdfStage] Could not determine pageNumber for:', assetId);
        alert('Invalid asset ID');
        setIsReplacing(null);
        return;
      }

      const pageNumber = parseInt(match[1], 10);
      console.log('[PostPdfStage] Extracted pageNumber:', pageNumber);

      // Create form data
      const formData = new FormData();
      formData.append('pageNumber', pageNumber.toString());
      formData.append('stage', 'postPdf');
      formData.append('file', file);
      console.log('[PostPdfStage] FormData created, file appended:', file.name);

      // Call API endpoint
      const apiUrl = `/api/orders/${orderId}/replace-image`;
      console.log('[PostPdfStage] Calling API:', apiUrl);
      
      const response = await fetch(apiUrl, {
        method: 'POST',
        body: formData,
      });

      console.log('[PostPdfStage] API response status:', response.status, response.statusText);

      if (!response.ok) {
        let errorMessage = 'Failed to replace image';
        try {
          const errorBody = await response.json();
          errorMessage = extractApiErrorMessage(errorBody, errorMessage);
          console.error('[PostPdfStage] API error response:', errorBody);
        } catch {
          errorMessage = `Server error: ${response.status} ${response.statusText}`;
          console.error('[PostPdfStage] Failed to parse error response');
        }
        throw new Error(errorMessage);
      }

      const result = await response.json();
      console.log('[PostPdfStage] Image replaced successfully:', result);

      // Refresh the order data to show updated image
      if (onRefresh) {
        console.log('[PostPdfStage] Calling onRefresh...');
        await onRefresh();
        console.log('[PostPdfStage] onRefresh completed');
        
        // Force reload of pages to get updated manifest with new Cloudflare Images data
        // Reset the refs to force a fresh load from manifest
        imagesFoundRef.current = false;
        pagesLoadedRef.current = false;
        
        // Reload pages from manifest (will fetch fresh manifest with updated Cloudflare Images URLs)
        // This ensures we get the new Cloudflare Images URL from the updated manifest
        console.log('[PostPdfStage] Reloading pages from manifest to get updated Cloudflare Images data...');
        
        // Call loadPages directly to reload from updated manifest
        if (loadPagesRef.current) {
          await loadPagesRef.current(assetId);
          console.log('[PostPdfStage] Pages reloaded from manifest');
        } else {
          // Fallback: if loadPages not available yet, reload page
          console.warn('[PostPdfStage] loadPages not available, reloading page');
          setTimeout(() => {
            window.location.reload();
          }, 500);
        }
      } else {
        console.warn('[PostPdfStage] No onRefresh callback provided');
        // Fallback: reload the page
        window.location.reload();
      }
    } catch (error: any) {
      console.error('[PostPdfStage] Replace failed with error:', error);
      console.error('[PostPdfStage] Error stack:', error.stack);
      alert(error.message || 'Failed to replace image');
    } finally {
      console.log('[PostPdfStage] Clearing isReplacing state');
      setIsReplacing(null);
    }
  };

  // Handler for flagging/unflagging individual pages
  const handlePageFlag = async (assetId: string) => {
    const currentPage = pageAssets.find(p => p.id === assetId);
    if (!currentPage) {
      console.error('[PostPdfStage] Page not found for flagging:', assetId);
      return;
    }
    
    const newFlaggedState = !currentPage.isFlagged;
    
    // Extract pageNumber from assetId (e.g., "p01" -> 1)
    const pageNumberMatch = assetId.match(/p(\d+)/);
    const pageNumber = pageNumberMatch ? parseInt(pageNumberMatch[1], 10) : null;
    
      // Update state immediately for responsive UI (optimistic update)
      setPageAssets(prev => {
        const updated = prev.map(page => 
          page.id === assetId ? { ...page, isFlagged: newFlaggedState } : page
        );
        // Optimistic flag count update (will be synced from API response)
        // No need to call setFlaggedCount - API response will update order.flags
        return updated;
      });
    
    // Persist flagging/unflagging to manifest via API
    if (pageNumber !== null) {
      try {
        const apiEndpoint = newFlaggedState ? `/api/orders/${orderId}/flag` : `/api/orders/${orderId}/unflag`;
        const response = await fetch(apiEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            pageNumber,
            stage: 'postPdf',
            ...manifestContext,
          })
        });
        
        if (!response.ok) {
          console.error(`[PostPdfStage] Failed to persist ${newFlaggedState ? 'flagging' : 'unflagging'}:`, response.statusText);
          // Revert the flag state if API call failed
          setPageAssets(prev => prev.map(page => 
            page.id === assetId ? { ...page, isFlagged: !newFlaggedState } : page
          ));
          alert(`Failed to ${newFlaggedState ? 'flag' : 'unflag'} page. Please try again.`);
        } else {
          const result = await response.json();
          // Successfully persisted
          if (newFlaggedState) {
            // User is flagging - add to manually flagged set, remove from unflagged set
            manuallyFlaggedRef.current.add(assetId);
            manuallyUnflaggedRef.current.delete(assetId);
          } else {
            // User is unflagging - add to manually unflagged set, remove from flagged set
            manuallyUnflaggedRef.current.add(assetId);
            manuallyFlaggedRef.current.delete(assetId);
          }
          
          // Update order flags and review stages from API response
          if (onOrderUpdate) {
            const updates: any = {};
            if (result.flags) {
              updates.flags = result.flags;
            }
            if (result.reviewStages) {
              updates.reviewStages = result.reviewStages;
            }
            if (Object.keys(updates).length > 0) {
              onOrderUpdate(updates);
            }
          }
          
          console.log(`[PostPdfStage] Successfully ${newFlaggedState ? 'flagged' : 'unflagged'} page:`, assetId);
        }
      } catch (error) {
        console.error(`[PostPdfStage] Error persisting ${newFlaggedState ? 'flagging' : 'unflagging'}:`, error);
        // Revert the flag state if API call failed
        setPageAssets(prev => prev.map(page => 
          page.id === assetId ? { ...page, isFlagged: !newFlaggedState } : page
        ));
        alert(`Failed to ${newFlaggedState ? 'flag' : 'unflag'} page. Please try again.`);
      }
    }
  };

  // Reset manually unflagged/flagged sets when order changes
  useEffect(() => {
    manuallyUnflaggedRef.current.clear();
    manuallyFlaggedRef.current.clear();
  }, [orderId]);

  const handleDownload = () => {
    if (pdfAsset.exists && pdfAsset.url) {
      const link = document.createElement('a');
      link.href = pdfAsset.url;
      link.download = `complete_book_${orderId}.pdf`;
      link.target = '_blank';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  };

  const handleFlag = async () => {
    const newFlaggedState = !pdfAsset.isFlagged;
    setPdfAsset(prev => ({ ...prev, isFlagged: newFlaggedState }));
    
    // Update flag count immediately
    await setFlaggedCount(orderId, 'postPdf', newFlaggedState ? 1 : 0);
    
    // Note: PDF asset flagging doesn't need manifest persistence since it's a single asset
    // The flag count in Supabase is sufficient for tracking
  };

  const isPreBriaApproved = order.reviewStages?.preBria?.status === 'approved';
  const isPostBriaApproved = order.reviewStages?.postBria?.status === 'approved';
  const allowApproveWithoutPdf =
    process.env.NODE_ENV !== 'production' ||
    process.env.NEXT_PUBLIC_ALLOW_APPROVAL_WITHOUT_PDF === 'true';
  const pdfUnavailableForEnv =
    Boolean(pdfAsset.error) &&
    pdfAsset.error !== null &&
    /environment|credential|not available in this environment/i.test(pdfAsset.error);
  // Check for flagged pages
  const flaggedPageCount = pageAssets.filter(asset => asset.isFlagged).length;
  
  // Can approve stage (for "Approve Stage" button)
  // Note: Only requires PostBria approval (not PreBria) because if workflow 3 completed,
  // it means the order already passed through PreBria and PostBria stages
  // Use workflow3Completed as a fallback indicator that PDF exists (even if async check hasn't completed)
  const canApproveStage =
    (!isGelatoBook || (workflow3Completed && !loadingPages && !pagesError && pageAssets.length > 0)) &&
    !pdfAsset.isFlagged &&
    flaggedPageCount === 0 && // Cannot approve if any pages are flagged
    isPostBriaApproved && // Only require PostBria approval (workflow 3 completion implies PreBria passed)
    (pdfAsset.exists || workflow3Completed || allowApproveWithoutPdf || pdfUnavailableForEnv);
  
  // Debug logging to help diagnose why button is disabled
  useEffect(() => {
    if (!canApproveStage) {
      console.log('[PostPdfStage] Approve Stage button disabled. Reasons:', {
        pdfAssetIsFlagged: pdfAsset.isFlagged,
        flaggedPageCount,
        isPostBriaApproved,
        pdfAssetExists: pdfAsset.exists,
        pdfAssetLoading: pdfAsset.loading,
        pdfAssetError: pdfAsset.error,
        workflow3Completed,
        allowApproveWithoutPdf,
        pdfUnavailableForEnv,
        canApproveStage
      });
    }
  }, [canApproveStage, pdfAsset.isFlagged, flaggedPageCount, isPostBriaApproved, pdfAsset.exists, pdfAsset.loading, pdfAsset.error, workflow3Completed, allowApproveWithoutPdf, pdfUnavailableForEnv]);
  
  // Can send for customer approval (requires stage to be approved first)
  const canApprove =
    approveStageConfirmed &&
    canApproveStage;
  
  const requiresPdfWarning =
    !isGelatoBook && !pdfAsset.exists && !allowApproveWithoutPdf && !pdfUnavailableForEnv;
  const devPdfNotice =
    !pdfAsset.exists && (allowApproveWithoutPdf || pdfUnavailableForEnv);
  
  // Handle approve stage
  const handleApproveStage = async () => {
    const targetStatus = approveStageConfirmed ? 'pending' : 'approved';
    try {
      await onApprove(targetStatus);
      setApproveStageConfirmed(targetStatus === 'approved');
      // Optional refresh to reflect server state
      if (onRefresh) {
        setTimeout(() => {
          onRefresh();
        }, 250);
      }
    } catch (e) {
      console.error('Approve PostPdf failed', e);
      alert('Failed to approve stage');
    }
  };
  
  // Un-confirm approval when flags are set
  useEffect(() => {
    if (pdfAsset.isFlagged || flaggedPageCount > 0) {
      setApproveStageConfirmed(false);
    }
  }, [pdfAsset.isFlagged, flaggedPageCount]);

  const currentSpread = spreads[currentSpreadIndex];
  const totalSpreads = spreads.length;
  const currentSpreadNumber = currentSpreadIndex + 1;

  const handlePreviousSpread = () => {
    if (currentSpreadIndex > 0) {
      setCurrentSpreadIndex(currentSpreadIndex - 1);
    }
  };

  const handleNextSpread = () => {
    if (currentSpreadIndex < totalSpreads - 1) {
      setCurrentSpreadIndex(currentSpreadIndex + 1);
    }
  };

  const handleSendToPrintClick = async () => {
    if (sendingToPrint || printActionDisabled) {
      return;
    }

    try {
      setSendingToPrint(true);
      let result: { message?: string } | void = undefined;
      if (onSendToPrint) {
        result = await onSendToPrint();
      }
      alert(
        result?.message ||
          'Order queued for print. It will be processed by the router when capacity is available (usually within 1–2 minutes).'
      );
    } catch (error: any) {
      if (error?.name === 'AbortError') return;
      console.error('[PostPdfStage] Failed to send to print:', error);
      alert(error?.message || 'Failed to send to print. Please try again.');
    } finally {
      setSendingToPrint(false);
    }
  };

  // Keyboard navigation - use ref to avoid stale closures
  useEffect(() => {
    const handleKeyPress = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        setCurrentSpreadIndex(prevIndex => {
          const maxIndex = spreadsLengthRef.current > 0 ? spreadsLengthRef.current - 1 : 0;
          
          // Update index based on key and bounds
          if (e.key === 'ArrowLeft' && prevIndex > 0) {
            return prevIndex - 1;
          } else if (e.key === 'ArrowRight' && prevIndex < maxIndex) {
            return prevIndex + 1;
          }
          return prevIndex;
        });
      }
    };

    window.addEventListener('keydown', handleKeyPress);
    return () => window.removeEventListener('keydown', handleKeyPress);
  }, []); // Empty deps - use ref instead of state

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: `
        .spread-container {
          display: flex;
          justify-content: center;
          align-items: flex-start;
          width: 100%;
        }

        .two-page-spread {
          display: flex;
          gap: 0; /* No gap between pages in print */
          width: 100%;
          max-width: 100%;
          height: auto;
        }

        .review-spread-page {
          width: 50%;
          aspect-ratio: 1 / 1;
        }

        .review-spread-page img {
          width: 100%;
          height: auto;
          object-fit: contain;
          display: block;
          aspect-ratio: 1 / 1;
        }

        .white-page {
          width: 50%;
          aspect-ratio: 1 / 1;
          background-color: white;
          /* Simulated white page - no image needed */
        }

        .cover-image-container {
          width: 50%;
          aspect-ratio: 1 / 1;
          overflow: hidden;
          position: relative;
          background-color: white;
        }

        .cover-image-container img {
          width: 200%;
          max-width: none;
          height: 100%;
          object-fit: fill;
          display: block;
          position: absolute;
          inset-block-start: 0;
        }

        .cover-image-container.front-cover img {
          right: 0;
        }

        .cover-image-container.back-cover img {
          left: 0;
        }
      `}} />
    <div className="space-y-8">
      <div className="space-y-6">
        {/* Show message if workflow 3 hasn't completed yet - replaces both page preview and book preview */}
        {!workflow3Completed && (
          <div className="bg-gray-50 rounded-lg p-8 text-center">
            <div className="mx-auto w-12 h-12 bg-gray-200 rounded-full flex items-center justify-center mb-4">
              <svg className="w-6 h-6 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
            </div>
            <h3 className="text-lg font-medium text-gray-900 mb-2">No Images Found</h3>
            <p className="text-gray-600 mb-4">
              Book preview images have not been generated yet. This typically happens when:
            </p>
            <ul className="text-sm text-gray-500 text-left max-w-md mx-auto space-y-1">
              <li>• Workflow 3 (Book Assembly) hasn't been completed yet</li>
              <li>• The book assembly process is still running</li>
              <li>• There was an error during the book assembly process</li>
            </ul>
            <div className="mt-6">
              <button
                onClick={() => window.location.reload()}
                className="inline-flex items-center px-4 py-2 border border-gray-300 rounded-md shadow-sm text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
              >
                <svg className="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                Refresh Page
              </button>
            </div>
          </div>
        )}

        {/* Final Compiled PDF Section - Only show when workflow 3 has completed */}
        {workflow3Completed && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-gray-900">{isGelatoBook ? 'Complete Book Preview' : 'Final Compiled PDF'}</h3>
              <p className="text-sm text-gray-600 mt-1">
                Review the complete personalized book before sending for customer approval
              </p>
              {pdfAsset.isFlagged && (
                <div className="mt-2 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800">
                  <Flag className="h-3 w-3 mr-1" />
                  Needs Attention
                </div>
              )}
            </div>
            
            <div className="flex space-x-3">
              {pdfAsset.exists && (
              <button
                onClick={handleDownload}
                className="inline-flex items-center px-4 py-2 border border-gray-300 rounded-md shadow-sm text-sm font-medium text-gray-700 bg-white hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
              >
                <Download className="h-4 w-4 mr-2" />
                Download PDF
              </button>
              )}
              <button
                onClick={handleFlag}
                className={`inline-flex items-center px-4 py-2 border rounded-md shadow-sm text-sm font-medium focus:outline-none focus:ring-2 focus:ring-offset-2 ${
                  pdfAsset.isFlagged
                    ? 'border-red-300 text-red-700 bg-red-50 hover:bg-red-100 focus:ring-red-500'
                    : 'border-gray-300 text-gray-700 bg-white hover:bg-gray-50 focus:ring-blue-500'
                }`}
              >
                <Flag className="h-4 w-4 mr-2" />
                {pdfAsset.isFlagged ? 'Unflag' : 'Flag for Review'}
              </button>
            </div>
          </div>
        )}

        {/* PDF Viewer - Page Preview - Only show when workflow 3 has completed */}

        {/* Show loading state only if workflow 3 has completed */}
        {workflow3Completed && loadingPages && (
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="h-[800px] bg-gray-50 flex items-center justify-center">
              <div className="text-center">
                <Loader2 className="h-8 w-8 text-gray-400 animate-spin mx-auto mb-2" />
                <p className="text-gray-500 text-sm">Loading book pages...</p>
              </div>
            </div>
          </div>
        )}

        {/* Show error state only if workflow 3 has completed */}
        {workflow3Completed && pagesError && (
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="h-[800px] bg-gray-50 flex items-center justify-center">
              <div className="text-center">
                <AlertCircle className="h-8 w-8 text-red-400 mx-auto mb-2" />
                <p className="text-red-600 text-sm font-medium">{pagesError}</p>
              </div>
            </div>
          </div>
        )}

        {/* Show "Preview Images Pending" only if workflow 3 is completed but no spreads exist yet */}
        {workflow3Completed && !loadingPages && !pagesError && pages.length === 0 && spreads.length === 0 && (
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="h-[800px] bg-gray-50 flex items-center justify-center">
              <div className="text-center max-w-md">
                <Loader2 className="h-12 w-12 text-blue-500 animate-spin mx-auto mb-4" />
                <h4 className="text-lg font-medium text-gray-900 mb-2">Preview Images Pending</h4>
                <p className="text-gray-600 text-sm mb-4">
                  Book preview images are being loaded. They will appear here automatically.
                </p>
                <p className="text-gray-500 text-xs">
                  This page will refresh automatically every 10 seconds.
                </p>
              </div>
            </div>
          </div>
        )}

        <div className={workflow3Completed && pageAssets.length > 0 && spreads.length > 0 && !pagesError ? 'admin-page-review-layout' : 'space-y-4'}>
          <div className="min-w-0">
        {workflow3Completed && !pagesError && spreads.length > 0 && currentSpread && (
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden shadow-sm">
            {/* Viewer Header */}
            <div className="bg-gray-50 px-6 py-3 border-b border-gray-200">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium text-gray-700">
                  Spread {currentSpreadNumber} of {totalSpreads}
                  {currentSpread.coverData && currentSpread.coverData.isFrontCover && (
                    <span className="text-gray-500 ml-2">(Front Cover)</span>
                  )}
                  {currentSpread.coverData && currentSpread.coverData.isBackCover && (
                    <span className="text-gray-500 ml-2">(Back Cover)</span>
                  )}
                  {!currentSpread.coverData && currentSpread.leftPage && currentSpread.rightPage && (
                    <span className="text-gray-500 ml-2">
                      (Pages {currentSpread.leftPage.pageNumber} & {currentSpread.rightPage.pageNumber})
                    </span>
                  )}
                  {!currentSpread.coverData && currentSpread.leftPage && !currentSpread.rightPage && (
                    <span className="text-gray-500 ml-2">
                      (Page {currentSpread.leftPage.pageNumber})
                    </span>
                  )}
                  {!currentSpread.coverData && !currentSpread.leftPage && currentSpread.rightPage && (
                    <span className="text-gray-500 ml-2">
                      (Page {currentSpread.rightPage.pageNumber})
                    </span>
                  )}
                </span>
                <label className="sr-only" htmlFor="review-spread">Go to spread</label>
                <select id="review-spread" className="min-h-11 max-w-full rounded-lg border border-gray-200 bg-white px-2 text-sm"
                  value={currentSpreadIndex} onChange={(event) => setCurrentSpreadIndex(Number(event.target.value))}>
                  {spreads.map((spread, index) => <option value={index} key={index}>
                    {spread.coverData ? (spread.coverData.isBackCover ? 'Back cover' : 'Front cover') : 'Spread ' + (index + 1)}
                  </option>)}
                </select>
                <div className="flex items-center gap-3">
                  <button
                    onClick={handlePreviousSpread}
                    disabled={currentSpreadIndex === 0}
                    className="p-2 rounded-md hover:bg-gray-200 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                    aria-label="Previous spread"
                  >
                    <ChevronLeft className="h-5 w-5 text-gray-600" />
                  </button>
                  <button
                    onClick={handleNextSpread}
                    disabled={currentSpreadIndex >= totalSpreads - 1}
                    className="p-2 rounded-md hover:bg-gray-200 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                    aria-label="Next spread"
                  >
                    <ChevronRight className="h-5 w-5 text-gray-600" />
                  </button>
                </div>
              </div>
            </div>

            {/* Spread Display Area */}
            <div className="bg-gray-100 flex items-center justify-center p-8 relative">
              <div className="spread-container w-full max-w-full">
                <div className="two-page-spread">
                  {(['left', 'right'] as const).map(side => {
                    const cover = currentSpread.coverData;
                    if (cover && (side === 'left' ? cover.isBackCover : cover.isFrontCover)) {
                      const isBackCover = side === 'left';
                      const geometry = order.bookContext?.coverGeometryMm;
                      const panel = isBackCover ? geometry?.backPanel : geometry?.frontPanel;
                      const crop = geometry && panel ? {
                        width: `${100 * geometry.coverCanvas.w / panel.w}%`,
                        height: `${100 * geometry.coverCanvas.h / panel.h}%`,
                        left: `${-100 * panel.x / panel.w}%`,
                        top: `${-100 * panel.y / panel.h}%`,
                        right: 'auto',
                      } : undefined;
                      return <div
                        key={side}
                        className={`cover-image-container ${isBackCover ? 'back-cover' : 'front-cover'}`}
                        style={panel ? { aspectRatio: panel.w / panel.h } : undefined}
                      >
                        <ReviewImage
                          sources={cover.sources}
                          alt={isBackCover ? 'Back Cover' : 'Front Cover'}
                          style={crop}
                        />
                      </div>;
                    }
                    const page = side === 'left' ? currentSpread.leftPage : currentSpread.rightPage;
                    return page ? <div key={side} className="review-spread-page">
                      <ReviewImage sources={page.reviewImageSources ?? [page.previewImageUrl]} alt={getPageTitle(page)} />
                    </div> : <div key={side} className="white-page" />;
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

          </div>
        {/* Page Preview Images Grid - Only show when workflow 3 has completed */}
        {workflow3Completed && pageAssets.length > 0 && (
          <AssetGrid
            title="Page thumbnails"
            compact
            description="Open a page to review, download, replace, or flag it."
            assets={pageAssets}
            onDownload={handlePageDownload}
            onReplace={handlePageReplace}
            onFlag={handlePageFlag}
            onApprove={() => {}}
            canApprove={false}
            isApproved={false}
            isReplacing={isReplacing}
          />
        )}

        </div>

        {/* PDF Info */}
        <div className="bg-gray-50 rounded-lg p-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
            <div>
              <span className="text-gray-500">{isGelatoBook ? 'Print PDF:' : 'File Size:'}</span>
              <span className="ml-1 text-gray-900">{isGelatoBook ? 'Prepared at print step' : 'Not measured'}</span>
            </div>
            <div>
              <span className="text-gray-500">Pages:</span>
              <span className="ml-1 text-gray-900">{pages.length || 14}</span>
            </div>
            <div>
              <span className="text-gray-500">Format:</span>
              <span className="ml-1 text-gray-900">{printFormatLabel}</span>
            </div>
            <div>
              <span className="text-gray-500">Status:</span>
              <span className="ml-1 text-gray-900">
                {pdfAsset.isFlagged ? 'Needs Review' : 'Ready'}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="bg-gray-50 rounded-lg p-6">
        <div className="flex flex-col items-stretch gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1">
            <h4 className="text-lg font-medium text-gray-900">{actionCardTitle}</h4>
            <p className="text-sm text-gray-600 mt-1">
              {existingGelato ? 'This book has a saved Gelato submission. Check its status before taking further action.' : showPrintAction
                ? (order.isWorkflowTest ? 'The customer approved the preview. Prepare the print PDF and quote; submission stays held for your separate review.' : order?.printProvider === 'gelato' ? `The customer approved the preview. Create ${printBookCount > 1 ? `${printBookCount} held drafts` : 'a held draft'} for review before printing.` : `The customer approved the preview. Queue ${printBookCount > 1 ? `all ${printBookCount} books` : 'this order'} for print production.`)
                : isApproved && notificationWasSent
                ? 'Customer preview was sent. Wait for customer approval before printing.'
                : isApproved && hasExistingPreview && notificationSuppressed
                ? 'Test preview is ready. Open the link to review and approve it; customer messages are suppressed.'
                : isApproved && hasExistingPreview
                ? 'Preview link exists, but the customer notification has not been sent.'
                : isApproved
                ? notificationSuppressed ? 'Page review is approved. Create a test preview to review and approve it before printing; customer messages are suppressed.' : 'Page review is approved. Send the customer preview before printing.'
                : requiresPdfWarning
                ? 'The compiled PDF must be generated before sending for customer approval.'
                : !isPostBriaApproved
                ? 'The Post-Bria stage must be approved before final PDF review can begin.'
                : pdfAsset.isFlagged
                ? 'Please address the flagged issues before sending for customer approval.'
                : !approveStageConfirmed
                ? 'First approve this stage, then send for customer approval.'
                : 'Review the compiled PDF and approve when ready for production.'}
            </p>
            {(devPdfNotice || isGelatoBook) && (
              <p className="text-xs text-gray-500 mt-2">
                {isGelatoBook ? 'This stage reviews page previews. The combined print PDF and fulfillment quote are prepared at the print step.' : `PDF not detected (${pdfAsset.error || 'unavailable'}). Verify the compiled PDF before customer approval.`}
              </p>
            )}
          </div>
          
          <div className="flex flex-wrap gap-3 sm:ml-8 sm:shrink-0">
            {existingGelato ? (onViewPrintStatus ? <button onClick={onViewPrintStatus} className="w-full rounded-md bg-blue-600 px-4 py-2 text-white sm:w-auto">View Print Status</button> : null) : isApproved ? (
              showPrintAction ? (
                <button
                  onClick={handleSendToPrintClick}
                  disabled={sendingToPrint || printActionDisabled}
                  className={`inline-flex w-full items-center justify-center whitespace-normal px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-offset-2 sm:w-auto sm:whitespace-nowrap ${
                    sendingToPrint || printActionDisabled
                      ? 'bg-indigo-500/70 text-white cursor-not-allowed focus:ring-indigo-500'
                      : 'bg-indigo-600 text-white hover:bg-indigo-700 focus:ring-indigo-500'
                  }`}
                >
                  {sendingToPrint || printActionPending ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <Printer className="h-4 w-4 mr-2" />
                  )}
                  {sendingToPrint || printActionPending ? 'Sending...' : printActionLabel}
                </button>
              ) : (
              <button
                onClick={onInitiateWorkflow}
                  disabled={approvalSendDisabled}
                  className={`inline-flex w-full items-center justify-center whitespace-normal px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-offset-2 sm:w-auto sm:whitespace-nowrap ${
                    finalApprovalIsLoading
                      ? 'bg-green-500/70 text-white cursor-wait focus:ring-green-500'
                      : previewJustSent && notificationWasSent
                      ? 'bg-gray-300 text-gray-600 cursor-not-allowed focus:ring-gray-400'
                      : notificationFailed
                      ? 'bg-amber-600 text-white hover:bg-amber-700 focus:ring-amber-500'
                      : 'bg-green-600 text-white hover:bg-green-700 focus:ring-green-500'
                }`}
              >
                  {finalApprovalIsLoading ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : previewJustSent && notificationWasSent ? (
                    <CheckCircle className="h-4 w-4 mr-2" />
                ) : (
                  <Play className="h-4 w-4 mr-2" />
                )}
                  {approvalSendLabel}
              </button>
              )
            ) : (
              <>
                {/* Step 1: Approve Stage */}
                <button
                  onClick={handleApproveStage}
                  disabled={approveStageConfirmed ? false : !canApproveStage}
                  className={`inline-flex items-center px-4 py-2 rounded-md text-sm font-medium focus:outline-none focus:ring-2 focus:ring-offset-2 transition-all ${
                    approveStageConfirmed
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 focus:ring-emerald-500'
                      : canApproveStage
                      ? 'bg-slate-100 text-slate-700 border border-slate-300 hover:bg-slate-200 hover:border-slate-400 focus:ring-slate-500'
                      : 'bg-gray-50 text-gray-400 border border-gray-200 cursor-not-allowed'
                  }`}
                >
                  {approveStageConfirmed ? (
                    <>
                      <CheckCircle className="h-4 w-4 mr-2" />
                      Approve Stage
                    </>
                  ) : (
                    <>
                      <CheckCircle className="h-4 w-4 mr-2" />
                      Approve Stage
                    </>
                  )}
                </button>
                
                {/* Step 2: Send for Customer Approval */}
                <button
                  onClick={() => onApprove('approved')}
                  disabled={!canApprove}
                  className={`inline-flex items-center px-4 py-2 rounded-md focus:outline-none focus:ring-2 focus:ring-offset-2 ${
                    !canApprove
                      ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                      : 'bg-blue-600 text-white hover:bg-blue-700 focus:ring-blue-500'
                  }`}
                >
                  <CheckCircle className="h-4 w-4 mr-2" />
                  Send for Customer Approval
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {approvalRefreshRequired && <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm">
        <p>The preview request needs confirmation. Refresh the order to check its link and notification status.</p>
        <button type="button" className="mt-1 min-h-11 font-semibold underline" onClick={() => void onRefresh?.()}>Refresh order status</button>
      </div>}
      {(finalApprovalError || finalApprovalResult || order.customerApprovalStatus || hasExistingPreview) && (
        <div className="mt-4 space-y-4">
          {finalApprovalError && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 flex items-start space-x-3">
              <AlertCircle className="h-5 w-5 mt-0.5" />
              <div>
                <p className="font-medium">
                  {previewUrl ? 'Customer notification not sent' : 'Failed to send customer preview'}
                </p>
                <p>{finalApprovalError}</p>

              </div>
            </div>
          )}

          <div className="rounded-lg border border-gray-200 bg-white p-4">
            <h5 className="text-sm font-semibold text-gray-900 mb-2">Customer Preview Status</h5>
            <div className="space-y-2 text-sm text-gray-700">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">Status:</span>
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    customerApprovalStatusClass
                  }`}
                >
                  {customerApprovalStatusLabel}
                </span>
              </div>

              {previewRequestedAt && (
                <p>
                  <span className="font-medium">Requested:</span>{' '}
                  <span className="whitespace-nowrap">{formatDate(previewRequestedAt)}</span>
                </p>
              )}
              {order.customerApprovalApprovedAt && (
                <p>
                  <span className="font-medium">Approved:</span>{' '}
                  <span className="whitespace-nowrap">{formatDate(order.customerApprovalApprovedAt)}</span>
                </p>
              )}
              {typeof order.revisionCount === 'number' && (
                <p>
                  <span className="font-medium">Revisions Used:</span>{' '}
                  {order.revisionCount} / 1
                </p>
              )}
            </div>

            {(previewJustSent || hasExistingPreview || finalApprovalIsLoading) && (
              <div className="mt-4 space-y-3 rounded-md bg-gray-50 p-3 text-sm text-gray-800 border border-gray-200">
                <div className="flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <p className="font-medium text-gray-900">Preview Link</p>
                    <p className="text-xs text-gray-600">
                      {notificationSuppressed
                        ? 'Test messages are suppressed. Open the preview link to review and approve the book.'
                        : notificationWasSent
                        ? 'Preview generated and awaiting customer response.'
                        : previewJustSent || hasExistingPreview
                        ? 'Preview link generated. Customer notification has not been sent.'
                        : 'Share this URL with the customer if Amazon messaging is unavailable.'}
                    </p>
                  </div>
                  {previewUrl && (
                    <div className="flex items-center gap-2">
                      {/^https?:\/\//.test(previewUrl) && <a className="rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-blue-700 underline" href={previewUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open preview</a>}
                      <button
                        onClick={() => {
                          if (!previewUrl) return;
                          navigator.clipboard.writeText(previewUrl);
                          setCopied(true);
                          setTimeout(() => setCopied(false), 2500);
                        }}
                        className="inline-flex items-center rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500"
                      >
                        <Clipboard className="h-3.5 w-3.5 mr-1" />
                        {copied ? 'Copied!' : 'Copy'}
                      </button>
                      <button
                        onClick={async () => {
                          if (!orderId || generatingPdf) return;
                          setGeneratingPdf(true);
                          try {
                            const response = await fetch(`/api/orders/${orderId}/generate-approval-pdf`);
                            if (!response.ok) {
                              throw new Error('Failed to generate PDF');
                            }
                            // Open in new tab for user to print/save
                            const blob = await response.blob();
                            const url = window.URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `approval-${orderId}.html`;
                            document.body.appendChild(a);
                            a.click();
                            document.body.removeChild(a);
                            window.URL.revokeObjectURL(url);
                          } catch (error: any) {
                            console.error('Error generating PDF:', error);
                            alert(`Failed to generate PDF: ${error.message}`);
                          } finally {
                            setGeneratingPdf(false);
                          }
                        }}
                        disabled={generatingPdf}
                        className="inline-flex items-center rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        title="Download the approval document for manual Amazon messaging"
                      >
                        {generatingPdf ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                            Generating...
                          </>
                        ) : (
                          <>
                            <Download className="h-3.5 w-3.5 mr-1" />
                            Download approval document
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>

                <div className="rounded border border-gray-200 bg-white px-2 py-1 text-xs text-gray-700 break-all">
                  {previewUrl ||
                    (finalApprovalIsLoading
                      ? 'Generating preview link...'
                      : hasExistingPreview
                      ? 'Preview link not available. Refresh to retry.'
                      : 'Preview link not yet created.')}
                </div>

                {previewExpiresAt && (
                  <p className="text-xs text-gray-500">
                    Expires <span className="whitespace-nowrap">{formatDate(previewExpiresAt)}</span>
                  </p>
                )}

                {previewToken && (
                  <p className="text-xs text-gray-500 break-all">
                    Token: <code>{previewToken}</code>
                  </p>
                )}

                {(previewJustSent || hasExistingPreview) && order.customerApprovalStatus === 'pending' && (
                  <p className="text-xs text-gray-500">
                    {notificationSuppressed
                        ? 'Test messages are suppressed. Open the preview link to review and approve the book.'
                        : notificationWasSent
                      ? 'Use the copy button above if you need to resend manually.'
                      : 'Use Send Customer Notification after fixing configuration, or copy the link manually.'}
                  </p>
                )}

                {finalApprovalResult?.tokenCreated === false && (
                  <p className="text-xs text-gray-500">
                    Existing preview token reused for this customer.
                  </p>
                )}

                {latestNotification && (
                  <div className="space-y-1 text-xs">
                    <p className="font-medium text-gray-900">
                      {latestNotification.channel === 'email' ? 'Email' : 'Amazon Message Center'}
                    </p>
                    <p className="text-gray-700">
                      {notificationSuppressed
                        ? 'Test messages are suppressed. Open the preview link to review and approve the book.'
                        : notificationWasSent
                        ? (latestNotification.channel === 'email'
                          ? 'Preview link sent via email.'
                          : 'Preview link sent via Amazon Message Center.')
                        : finalApprovalResult?.notification?.reason ||
                          order.customerPreview?.notification?.errorMessage ||
                          'Notification not sent.'}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
    </>
  );
}
