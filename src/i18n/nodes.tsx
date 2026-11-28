/**
 * React elements inside a translated sentence: the dictionary keeps the whole sentence with `{holes}`, the
 * component fills them with elements:
 *
 *   en: hint: 'Press {key} to search'
 *   tn(t('header.hint'), { key: <span className="kbd">Ctrl K</span> })
 *
 * `t()` leaves unknown holes as they are, so plain params and element holes can be mixed.
 */
import { Fragment, type ReactNode } from 'react';

export function tn(text: string, nodes: Record<string, ReactNode>): ReactNode {
  const parts = text.split(/\{(\w+)\}/g);
  if (parts.length === 1) return text;
  return parts.map((part, i) => (i % 2 === 1 ? <Fragment key={i}>{part in nodes ? nodes[part] : `{${part}}`}</Fragment> : part));
}
