import { useEffect, useState } from 'preact/hooks';

export type Route = { url: string; from: string | null };
const current = (): Route => ({ url: location.pathname + location.search, from: history.state?.from ?? null });
export function useRouter() {
  const [route, setRoute] = useState(current);
  useEffect(() => {
    history.scrollRestoration = 'manual';
    const onPop = () => setRoute(current()); window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  function navigate(url: string, from: string | null = null, replace = false) {
    history[replace ? 'replaceState' : 'pushState']({ app: true, from }, '', url); setRoute(current());
  }
  function back() { if (route.from) history.back(); else navigate('/', null, true); }
  return { route, navigate, back };
}
export type Navigate = (url: string, from?: string | null, replace?: boolean) => void;
