/** One mark for the installed player, account screens and listener tabs. */
export function BrandMark() {
  return <img aria-hidden="true" className="brand-mark" src="/icon.svg" alt="" width="40" height="40" />;
}

export function PageTitle({ children }: { children: string }) {
  return (
    <h1 className="page-title">
      <BrandMark />
      {children}
    </h1>
  );
}
