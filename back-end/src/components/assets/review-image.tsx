'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';

interface ReviewImageProps {
  sources: readonly string[];
  alt: string;
  className?: string;
  style?: CSSProperties;
  loading?: 'eager' | 'lazy';
}

export function ReviewImage(props: ReviewImageProps) {
  return <ReviewImageAttempt key={JSON.stringify(props.sources)} {...props} />;
}

function ReviewImageAttempt({ sources, alt, className, style, loading }: ReviewImageProps) {
  const [index, setIndex] = useState(0);
  const [retry, setRetry] = useState(false);
  const [restart, setRestart] = useState(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (retryTimer.current !== null) clearTimeout(retryTimer.current);
  }, []);

  const src = sources[index];
  if (!src) {
    return <div className="flex min-h-20 w-full flex-col items-center justify-center gap-2 p-3 text-center text-sm text-gray-600">
      <span role="status">{alt} image unavailable</span>
      <button type="button" className="relative z-10 rounded bg-white px-2 py-1 underline" onClick={event => {
        event.stopPropagation();
        setIndex(0);
        setRetry(false);
        setRestart(current => current + 1);
      }}>
        Retry image
      </button>
    </div>;
  }

  const original = src.startsWith('/api/assets/');
  const requestUrl = original && (retry || restart > 0)
    ? `${src}${src.includes('?') ? '&' : '?'}reviewRetry=${restart}-${Number(retry)}`
    : src;

  return <img
    key={`${restart}-${index}-${Number(retry)}`}
    src={requestUrl}
    alt={alt}
    className={className}
    style={style}
    loading={loading}
    decoding="async"
    onError={() => {
      if (original && index === sources.length - 1 && !retry) {
        if (retryTimer.current === null) {
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            setRetry(true);
          }, 800);
        }
        return;
      }
      setIndex(current => current === index ? index + 1 : current);
    }}
  />;
}
