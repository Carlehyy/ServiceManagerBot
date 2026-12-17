/** 数据到达后的整块揭示：只淡入，不逐项移动；减少动效时缩短为 150ms。 */
export const HOT_TOPICS_REVEAL = [
  'animate-in fade-in-0',
  'duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] transition-none',
  'motion-reduce:[animation-duration:150ms]!',
].join(' ')
