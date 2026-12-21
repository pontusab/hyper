// Inter Black, outlined with the banner's 0.2 lean. One silhouette keeps the
// first paint, particle positions and lightning contacts independent of fonts.
export const MARK_WIDTH = 1012
export const MARK_HEIGHT = 218
export const SURGE_PERIOD = 3.6
export const MARK_PATH = [
  "M0 218 44 0H103L86 83H165L181 0H241L197 218H138L155 131H77L59 218Z",
  "M291 218 306 142 253 0H323L341 66Q344 77 345 93Q353 77 361 66L403 0H473L365 142 350 218Z",
  "M442 218 485 0H579Q604 0 620 10T643 37Q650 54 645 77T627 118Q613 135 592 144T547 154H490L500 108H544Q565 108 576 93Q581 87 583 77Q590 47 556 47H535L501 218Z",
  "M630 218 674 0H832L822 48H724L716 85H806L797 131H707L699 171H797L787 218Z",
  "M806 218 850 0H944Q968 0 985 9T1008 34Q1015 51 1010 74T992 114Q978 130 958 138T913 146H857L866 100H910Q943 100 949 74Q954 47 921 47H900L866 218ZM924 218 891 118H954L989 218Z",
].join(" ")

let mask: Uint8ClampedArray | undefined

export function getMarkMask() {
  if (!mask) {
    const canvas = document.createElement("canvas")
    canvas.width = MARK_WIDTH
    canvas.height = MARK_HEIGHT
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.fill(new Path2D(MARK_PATH))
    mask = ctx.getImageData(0, 0, MARK_WIDTH, MARK_HEIGHT).data
  }
  const pixels = mask
  return (x: number, y: number) =>
    x >= 0 &&
    x < MARK_WIDTH &&
    y >= 0 &&
    y < MARK_HEIGHT &&
    (pixels[(y * MARK_WIDTH + x) * 4 + 3] ?? 0) > 127
}
