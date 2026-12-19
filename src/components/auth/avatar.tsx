/** Initials for a user without a photo: "Waleed Arif" → "WA", "hunza@…" → "H". */
export function initialsFor(name: string | null, email: string): string {
  const source = name?.trim() || email.split("@")[0] || "?";
  const words = source.split(/[\s._-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[words.length - 1][0] : source[0];
  return letters.toUpperCase();
}

/** Square avatar: the Google profile photo, or initials on carbon. Decorative (alt=""). */
export function Avatar({
  name,
  email,
  image,
  size = 40,
}: {
  name: string | null;
  email: string;
  image: string | null;
  size?: number;
}) {
  if (image && image.startsWith("https://")) {
    return (
      // A Google profile photo (lh3.googleusercontent.com); a plain <img>
      // avoids routing every avatar through the image optimiser.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={image}
        alt=""
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        className="shrink-0 rounded-full bg-wash object-cover"
        style={{ width: size, height: size }}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-carbon text-sm font-bold tracking-tight text-sheet"
      style={{ width: size, height: size }}
    >
      {initialsFor(name, email)}
    </span>
  );
}
