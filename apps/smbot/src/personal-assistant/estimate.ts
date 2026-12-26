export function estimate(value: string) {
  return Math.ceil((value.length + 3 * (value.match(/[^\x00-\x7f]/g)?.length ?? 0)) / 4)
}
