import { fonts, palettes, readerDefaults, type ReaderPreferences } from './readerPreferences';

export function ReaderAppearance({ preferences, pdf, onChange }: {
  preferences: ReaderPreferences;
  pdf: boolean;
  onChange: (preferences: ReaderPreferences) => void;
}) {
  function choice<K extends 'flow' | 'font' | 'align'>(field: K, label: string, values: [ReaderPreferences[K], string][]) {
    return (
      <label className="reader-setting">
        <span>{label}</span>
        <select value={preferences[field]} onChange={(event) => {
          const value = values.find(([key]) => key === event.target.value)?.[0];
          if (value) onChange({ ...preferences, [field]: value });
        }}>
          {values.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
        </select>
      </label>
    );
  }

  function range(field: 'size' | 'weight' | 'spacing' | 'margin' | 'scrollSpeed' | 'zoom', label: string, min: number, max: number, step: number, unit = '') {
    return (
      <label className="reader-setting">
        <span>{label}</span>
        <input type="range" min={min} max={max} step={step} value={preferences[field]}
          onChange={(event) => onChange({ ...preferences, [field]: Number(event.target.value) })} />
        <output aria-hidden="true">{preferences[field]}{unit}</output>
      </label>
    );
  }

  return (
    <div className="reader-appearance">
      {pdf ? range('zoom', 'PDF zoom', 100, 200, 25, '%') : <>
        {range('size', 'Font size', 14, 42, 1, ' px')}
        {range('spacing', 'Line spacing', 1.2, 2.4, .05)}
      </>}
      <fieldset>
        <legend className="mb-2 text-sm font-semibold">Color mode · {preferences.palette}</legend>
        <div className="reader-swatches">
          {Object.entries(palettes).map(([name, [paper, ink, line]]) => (
            <label key={name} title={name}
              style={{ background: paper, color: ink, borderColor: line }}>
              <input type="radio" name="reader-palette" checked={preferences.palette === name}
                onChange={() => onChange({ ...preferences, palette: name as keyof typeof palettes })} />
              <span aria-hidden="true">{preferences.palette === name ? '✓' : 'Aa'}</span>
              <span className="palette-name">{name}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {range('scrollSpeed', 'Auto-scroll speed', 5, 120, 5, ' px/s')}
      {!pdf && <>
        {choice('flow', 'Page layout', [['scroll', 'Vertical scroll'], ['flip', 'Horizontal pages']])}
        {choice('font', 'Typeface', Object.keys(fonts).map((font) => [font as keyof typeof fonts, font]))}
        {range('weight', 'Font weight', 300, 800, 100)}
        {choice('align', 'Text alignment', [['start', 'Book direction'], ['left', 'Left'], ['center', 'Center'], ['right', 'Right'], ['justify', 'Justify']])}
        {range('margin', 'Page margins', 8, 64, 4, ' px')}
      </>}
      <button type="button" className="reader-control" onClick={() => onChange({ ...readerDefaults, wpm: preferences.wpm })}>
        Reset appearance
      </button>
    </div>
  );
}
