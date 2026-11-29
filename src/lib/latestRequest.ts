/** A request may publish only while its generation is current. */
export function latestRequest() {
  let generation = 0;
  return {
    start() {
      const mine = ++generation;
      return () => mine === generation;
    },
    invalidate() { generation++; },
  };
}
