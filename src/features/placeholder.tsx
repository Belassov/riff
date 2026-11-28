/** Temporary stub used while a feature is being built. Delete once all features are implemented. */
export function Placeholder({ name, style }: { name: string; style?: React.CSSProperties }) {
  return <div className="label" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', ...style }}>{name}</div>;
}
