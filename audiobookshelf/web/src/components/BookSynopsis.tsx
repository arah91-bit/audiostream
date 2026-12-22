import { createElement, Fragment, useMemo, type ReactNode } from 'react';

const formattingTags = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'ul', 'ol', 'li']);
const discardedTags = new Set(['script', 'style', 'template', 'iframe', 'noscript']);

function renderProse(nodes: NodeListOf<ChildNode>): ReactNode[] {
  return Array.from(nodes, (node, key) => {
    if (node instanceof Text) return node.data;
    if (!(node instanceof HTMLElement) || discardedTags.has(node.localName)) return null;

    const tag = node.localName;
    if (tag === 'br') return createElement('br', { key });

    const children = renderProse(node.childNodes);
    return formattingTags.has(tag)
      ? createElement(tag, { key }, children)
      : createElement(Fragment, { key }, children);
  });
}

export function BookSynopsis({ summary }: { summary: string }) {
  const prose = useMemo(() => {
    // Parse in an inert template and rebuild with React elements and text only.
    const template = document.createElement('template');
    template.innerHTML = summary;
    return renderProse(template.content.childNodes);
  }, [summary]);

  return (
    <div className="mt-6">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] mb-2">
        Synopsis
      </h3>
      <div className="text-sm text-[var(--text-secondary)] leading-relaxed space-y-2 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5">
        {prose}
      </div>
    </div>
  );
}
