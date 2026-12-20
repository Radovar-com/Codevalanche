import { Links, Meta, Outlet, Scripts, ScrollRestoration } from '@remix-run/react';
export default function App() {
  return <html lang="en"><head><meta charSet="utf-8"/><title>ASTRA120 Remix</title><Meta/><Links/></head>
    <body><Outlet/><ScrollRestoration/><Scripts/></body></html>;
}
