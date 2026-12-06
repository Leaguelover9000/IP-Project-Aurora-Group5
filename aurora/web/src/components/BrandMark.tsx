// The brand mark: one lucide glyph ("Smile" — this is a dental clinic, and the patient is the
// face of it), inlined so it needs no icon package and no CDN, in the tile a page already styles.
// The tile is the primary blue; the glyph is white, which is where the contrast comes from.
const SMILE = (
  <>
    <circle cx="12" cy="12" r="10" />
    <path d="M8 14s1.5 2 4 2 4-2 4-2" />
    <line x1="9" y1="9" x2="9.01" y2="9" />
    <line x1="15" y1="9" x2="15.01" y2="9" />
  </>
);

export default function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {SMILE}
      </svg>
    </span>
  );
}
