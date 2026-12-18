import { useId, useState, type ComponentType } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ConfigurationView } from '@audiostream/shared';

type Props = {
  configuration: ConfigurationView;
  onSaved: (configuration: ConfigurationView) => void;
};

export function ProviderPanel({ title, status, form: Form, configuration, onSaved }: Props & {
  title: string;
  status: string;
  form: ComponentType<Props>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [edited, setEdited] = useState(false);
  return (
    <div className="provider-panel rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <button type="button" aria-expanded={open} aria-controls={id}
        className="flex w-full flex-wrap items-center gap-2 rounded-2xl p-4 text-left"
        onClick={() => setOpen(!open)}>
        <span className="grow font-semibold">{title}</span>
        <span className="provider-state text-xs text-[var(--text-secondary)]">
          {edited ? 'Unsaved changes' : status}
        </span>
        <span className="provider-error text-xs font-semibold">Check settings</span>
        <ChevronDown className={open ? 'size-5 rotate-180' : 'size-5'} aria-hidden="true" />
      </button>
      <div id={id} hidden={!open} className="px-4 pb-4" onChangeCapture={() => setEdited(true)}>
        <Form configuration={configuration} onSaved={value => { setEdited(false); onSaved(value); }} />
      </div>
    </div>
  );
}
