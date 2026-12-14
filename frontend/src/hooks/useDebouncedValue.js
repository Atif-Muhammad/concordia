import { useEffect, useState } from "react";

/** The value, updated only after it has stopped changing for `delay` ms (for search boxes that query the server). */
export default function useDebouncedValue(value, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}
