import { Star } from 'lucide-react';

export function PersonalRating({ rating }: { rating?: number | null }) {
  if (rating == null) return null;
  return (
    <span
      className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-amber-400"
      aria-label={`Your rating: ${rating} out of 5 stars`}
      title={`Your rating: ${rating}/5`}
    >
      <Star className="w-3 h-3 fill-amber-400" aria-hidden="true" />
      <span>{rating}/5</span>
    </span>
  );
}
