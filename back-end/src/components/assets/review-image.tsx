'use client';

import { useState } from 'react';

interface ReviewImageProps {
  sources: readonly string[];
  alt: string;
  className?: string;
  loading?: 'eager' | 'lazy';
}

export function ReviewImage(props: ReviewImageProps) {
  return <ReviewImageAttempt key={JSON.stringify(props.sources)} {...props} />;
}

function ReviewImageAttempt({ sources, alt, className, loading }: ReviewImageProps) {
  const [index, setIndex] = useState(0);
  const src = sources[index];

  if (!src) {
    return <div role="status" className="flex min-h-20 w-full items-center justify-center p-3 text-center text-sm text-gray-600">
      {alt} image unavailable
    </div>;
  }

  return <img
    key={index}
    src={src}
    alt={alt}
    className={className}
    loading={loading}
    decoding="async"
    onError={() => setIndex(current => current === index ? index + 1 : current)}
  />;
}
