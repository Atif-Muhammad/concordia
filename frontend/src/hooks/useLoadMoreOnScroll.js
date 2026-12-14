import { useEffect, useState } from "react";

/**
 * Infinite scroll for a useInfiniteQuery list: put the returned ref on an element under the list, and the next page
 * loads when that element scrolls into view.
 */
export default function useLoadMoreOnScroll({ hasNextPage, isFetchingNextPage, fetchNextPage }) {
  const [node, setNode] = useState(null);
  useEffect(() => {
    if (!node || !hasNextPage) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !isFetchingNextPage) fetchNextPage();
      },
      { rootMargin: "200px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, hasNextPage, isFetchingNextPage, fetchNextPage]);
  return setNode;
}
