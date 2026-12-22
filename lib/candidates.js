// 手动清理候选排序：只对列表排序，不改变候选集合、字段或删除逻辑。
const CANDIDATE_SORTS = ['age-desc', 'size-desc', 'size-asc']

function normalizeCandidateSort(sort) {
  return CANDIDATE_SORTS.includes(sort) ? sort : 'age-desc'
}

function candidateSize(item) {
  const size = Number(item && item.size)
  return Number.isFinite(size) && size > 0 ? size : 0
}

function candidateAge(item) {
  const age = Number(item && item.ageDays)
  return Number.isFinite(age) ? age : 0
}

function compareId(a, b) {
  const left = String(a && a.id != null ? a.id : '')
  const right = String(b && b.id != null ? b.id : '')
  return left < right ? -1 : (left > right ? 1 : 0)
}

function sortCandidates(items, sort) {
  const list = Array.isArray(items) ? items.slice() : []
  const mode = normalizeCandidateSort(sort)
  if (mode === 'size-desc') {
    return list.sort((a, b) => candidateSize(b) - candidateSize(a) || candidateAge(b) - candidateAge(a) || compareId(a, b))
  }
  if (mode === 'size-asc') {
    return list.sort((a, b) => candidateSize(a) - candidateSize(b) || candidateAge(b) - candidateAge(a) || compareId(a, b))
  }
  // 默认序保持原有行为：只按取整后的闲置天数从大到小，相同天数沿用快照稳定序。
  return list.sort((a, b) => candidateAge(b) - candidateAge(a))
}

export { CANDIDATE_SORTS, normalizeCandidateSort, sortCandidates }
