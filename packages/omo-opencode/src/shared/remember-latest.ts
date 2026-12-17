export function rememberLatest<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  value: Value,
  limit: number,
): Key | undefined {
  map.delete(key)
  map.set(key, value)
  if (map.size <= limit) return undefined
  const oldest = map.keys().next()
  if (oldest.done) return undefined
  map.delete(oldest.value)
  return oldest.value
}
