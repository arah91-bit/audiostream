import { useId, useLayoutEffect, useRef, useState, type ComponentType } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ConfigurationView } from '@audiostream/shared';

type Props = {
  configuration: ConfigurationView;
  onSaved: (configuration: ConfigurationView) => void;
};

function fieldValues(panel: HTMLDivElement) {
  return Array.from(panel.querySelectorAll('input'), input => {
    if (input.type === 'checkbox') return input.checked;
    // Secret fields start empty. Never copy the entered credentials into the baseline.
    return input.type === 'password' ? Boolean(input.value) : input.value;
  });
}

export function ProviderPanel({ title, status, form: Form, configuration, onSaved }: Props & {
  title: string;
  status: string;
  form: ComponentType<Props>;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [edited, setEdited] = useState(false);
  const [validation, setValidation] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const savedFields = useRef<(string | boolean)[]>([]);

  // Polling can replace configuration while another provider has an open draft.
  useLayoutEffect(() => {
    if (!edited && panel.current) savedFields.current = fieldValues(panel.current);
  }, [configuration, edited]);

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
      <div id={id} ref={panel} hidden={!open} className="px-4 pb-4"
        onInvalidCapture={event => {
          const input = event.target;
          if (input instanceof HTMLInputElement) setValidation(input.validationMessage);
        }}
        onChangeCapture={event => {
          setValidation('');
          setEdited(fieldValues(event.currentTarget).some((value, i) => value !== savedFields.current[i]));
        }}>
        <Form configuration={configuration} onSaved={value => { setEdited(false); onSaved(value); }} />
        {validation && <p role="alert" className="mt-2 text-sm">{validation}</p>}
      </div>
    </div>
  );
}
