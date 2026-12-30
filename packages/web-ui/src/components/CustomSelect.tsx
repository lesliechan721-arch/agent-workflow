import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icons.tsx';
import styles from './CustomSelect.module.css';

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  descriptionTone?: 'default' | 'mono';
  badge?: string;
  disabled?: boolean;
}

interface CustomSelectProps {
  options: readonly SelectOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  id?: string;
  className?: string;
  size?: 'regular' | 'compact';
  allowEmptyOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  loading?: boolean;
  statusMessage?: string;
  retryAction?: { label: string; onClick: () => void };
}

// Both popups need to stay inside the modal's interactive subtree.
export function useAnchoredPopup(minWidth: number) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [host, setHost] = useState<Element | null>(null);
  const id = useId();
  function open() {
    const button = trigger.current;
    if (button) setHost(button.closest('dialog') ?? button.closest('[role="dialog"]') ?? document.body);
  }
  const close = useCallback((restore = true) => {
    setHost(null);
    if (restore) trigger.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const button = trigger.current;
    const popup = panel.current;
    if (!host || !button || !popup) return;
    function position() {
      if (!button || !popup) return;
      const rect = button.getBoundingClientRect();
      const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - 24);
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      popup.style.width = width + 'px';
      popup.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)) + 'px';
      const flip = below < Math.min(popup.scrollHeight + 2, 360) && above > below;
      popup.style.maxHeight = Math.max(0, Math.min(360, flip ? above : below)) + 'px';
      popup.style.top = flip ? 'auto' : rect.bottom + 4 + 'px';
      popup.style.bottom = flip ? window.innerHeight - rect.top + 4 + 'px' : 'auto';
    }
    function outside(event: Event) {
      if (event.target instanceof Node && !popup?.contains(event.target) && !button?.contains(event.target)) {
        close(event.type !== 'focusin');
      }
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    popup.showPopover?.();
    position();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : undefined;
    resize?.observe(popup);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      resize?.disconnect();
      popup.hidePopover?.();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('click', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [host, minWidth, close]);
  return { trigger, panel, host, id, open, close };
}

export function CustomSelect({ options, value, onChange, placeholder, disabled, ariaLabel,
  ariaLabelledBy, id, className, size = 'regular', allowEmptyOpen, onOpenChange,
  loading, statusMessage, retryAction }: CustomSelectProps) {
  const popup = useAnchoredPopup(216);
  const [cursor, setCursor] = useState('');
  const selected = options.find(option => option.value === value);
  const enabled = options.filter(option => !option.disabled);
  const active = enabled.find(option => option.value === cursor) ?? enabled[0];
  const activeId = active ? popup.id + '-' + options.indexOf(active) : undefined;
  const unavailable = disabled || (!allowEmptyOpen && !enabled.length);
  const { host, close } = popup;
  const retry = useRef<HTMLButtonElement>(null);

  // Keep the opening field's callback through rerenders, including unmount on a tab switch.
  useLayoutEffect(() => {
    if (!host) return;
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [host]);

  useLayoutEffect(() => {
    if (!host) return;
    if (unavailable) close(false);
    else if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [host, unavailable, activeId, close]);

  function show(first = selected) {
    setCursor(first && !first.disabled ? first.value : enabled[0]?.value ?? '');
    popup.open();
  }
  function choose(option: SelectOption) {
    if (option.disabled) return;
    close();
    if (value !== option.value) onChange(option.value);
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>) {
    const key = event.key;
    if (key === 'Tab') {
      if (host && retry.current && !event.shiftKey) {
        event.preventDefault();
        retry.current.focus();
      } else if (host) close(false);
      return;
    }
    if (unavailable || !['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(key)) return;
    event.preventDefault();
    if (!host) {
      if (key === 'Home') show(enabled[0]);
      else if (key === 'End' || (key === 'ArrowUp' && !selected)) show(enabled.at(-1));
      else show();
    } else if (!active) return;
    else if (key === 'Enter' || key === ' ') choose(active);
    else {
      const index = enabled.indexOf(active);
      const next = key === 'Home' ? 0 : key === 'End' ? enabled.length - 1
        : Math.max(0, Math.min(enabled.length - 1, index + (key === 'ArrowDown' ? 1 : -1)));
      setCursor(enabled[next].value);
    }
  }

  return <>
    <button type="button" role="combobox" id={id} ref={popup.trigger} disabled={unavailable}
      className={[styles.trigger, styles[size], className].filter(Boolean).join(' ')}
      aria-label={ariaLabel} aria-labelledby={ariaLabelledBy} aria-haspopup="listbox"
      aria-expanded={!!host} aria-controls={host ? popup.id : undefined}
      aria-activedescendant={host ? activeId : undefined} onKeyDown={navigate}
      onClick={() => host ? close() : show()}>
      <span>{selected?.label ?? placeholder}</span><Icon name="chevronDown" size="xs" />
    </button>
    {host && createPortal(
      <div className={styles.panel} popover="manual" ref={popup.panel} id={popup.id} role="listbox" aria-busy={loading}
        aria-label={ariaLabel} aria-labelledby={ariaLabelledBy}>
        {options.map((option, index) => (
          <div id={popup.id + '-' + index} key={option.value} className={styles.option}
            data-active={active === option} role="option" aria-selected={option === selected}
            aria-disabled={option.disabled} onClick={() => choose(option)}
            onMouseMove={() => { if (!option.disabled) setCursor(option.value); }}>
            <div>
              {option.label}
              {option.description && <small>
                {option.descriptionTone === 'mono' ? <code>{option.description}</code> : option.description}
              </small>}
            </div>
            {option.badge && <span>{option.badge}</span>}
            {option === selected && <Icon name="check" size="sm" />}
          </div>
        ))}
        {statusMessage && <div className={styles.status} role="status">{statusMessage}</div>}
        {retryAction && <button ref={retry} className="btn btn-quiet" type="button" onClick={() => {
          popup.trigger.current?.focus({ preventScroll: true });
          retryAction.onClick();
        }}>{retryAction.label}</button>}
      </div>, host)}
  </>;
}
