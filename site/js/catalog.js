// The shop's menu. Edit this file to change the shop name, prices and cuts.
// It is shared by the phone (cards, live preview) and the server (AI prompts),
// so it must stay plain data with no browser-only code.

export const SHOP = {
  name: 'Saks & Sæbe',
  currency: 'kr.',
  // Set to your booking page to show a "Book dette klip" button under AI photos.
  bookingUrl: '',
  // The mirror is a member perk. AI photos are counted per phone per month
  // (a concept demo: nothing is checked on the server).
  membership: {
    name: 'Klubben',
    aiPhotosPerMonth: 3,
  },
};

// `prompt` is what the AI is told; null means "keep the person's own colour".
export const COLORS = [
  { id: 'natural', name: 'Naturlig', hex: null, prompt: null },
  { id: 'jet', name: 'Kulsort', hex: '#16110f', prompt: 'jet black' },
  { id: 'espresso', name: 'Espresso', hex: '#2f2018', prompt: 'deep espresso brown' },
  { id: 'chestnut', name: 'Kastanje', hex: '#5c3b26', prompt: 'warm chestnut brown' },
  { id: 'honey', name: 'Honning', hex: '#94693b', prompt: 'honey brown with soft golden tones' },
  { id: 'ash', name: 'Askeblond', hex: '#b39f7e', prompt: 'cool ash blonde' },
  { id: 'platinum', name: 'Platin', hex: '#ddd6c8', prompt: 'icy platinum blonde' },
  { id: 'silver', name: 'Sølv', hex: '#a3a3a3', prompt: 'polished silver grey' },
  { id: 'copper', name: 'Kobber', hex: '#97461f', prompt: 'rich copper red' },
];

// The live preview uses a real photo of each cut (public/looks/<id>.webp, made
// from public/looks/src/<id>.png by public/dev/bake.html). `look` is the drawn
// fallback for a cut without a photo (see hair.js for what each field does).
export const STYLES = [
  {
    id: 'classic',
    name: 'Klassisk herreklip',
    line: 'Saksklippet top, pænt tilspidsede sider',
    about: 'Den tidløse: kort og ryddeligt i siderne og nakken, med nok længde på toppen til at rede let til siden. Ser ordentlig ud til både arbejde og fest.',
    price: 350, minutes: 40, upkeep: 'Klip hver 4.–5. uge',
    prompt: 'a classic Scandinavian gentleman’s cut: neatly tapered, scissor-cut short back and sides, about 4 cm on top combed lightly to one side with natural texture and a tidy natural hairline',
    look: { top: 0.18, side: 0.07, peak: 1.1, flow: 'side', part: { x: -0.38, soft: true }, len: 0.32, lockW: 0.07, bend: 0.15, jitter: 0.2, gloss: 0.4, fade: { top: 0.4, bottom: 0.98, skin: 0.4 } },
  },
  {
    id: 'textured-crop',
    name: 'Textured crop',
    line: 'Tekstureret top, kort pandehår, skin fade',
    about: 'Kort, mat crop skubbet frem i et rent pandehår. Siderne fades helt ned til huden, så formen holder sig skarp i ugevis og kun kræver et minuts styling.',
    price: 350, minutes: 40, upkeep: 'Klip hver 3.–4. uge',
    prompt: 'a modern textured crop (French crop): the top is cut to about 4–5 cm with choppy, matte, piecey texture and pushed forward into a short, blunt, slightly uneven fringe resting on the upper forehead; a mid skin fade on the sides and back that blends from bare skin around the ears up into the top',
    look: { top: 0.2, side: 0.05, peak: 1.0, flow: 'forward', len: 0.26, lockW: 0.055, bend: 0.18, jitter: 0.35, gloss: 0.15, fringe: { y: 0.2, jag: 0.035, curve: 0.08 }, fade: { top: 0.05, bottom: 0.7, skin: 1 } },
  },
  {
    id: 'side-part',
    name: 'Sideskilning',
    line: 'Skarp skilning, redt over, korte sider',
    about: 'Den klassiske herreklipning: en skarp skilning, toppen redt over med naturlig glans og en blød overgang ved siderne og i nakken.',
    price: 340, minutes: 40, upkeep: 'Klip hver 4. uge',
    prompt: 'a classic side part: about 6–8 cm on top, combed over to one side from a sharp, clearly visible side part, with a smooth, natural-shine finish; the sides are tapered short and neat with a clean taper at the neck and around the ears',
    look: { top: 0.24, side: 0.09, peak: 1.15, flow: 'side', part: { x: -0.42 }, len: 0.5, lockW: 0.09, bend: 0.1, jitter: 0.1, gloss: 0.65, fade: { top: 0.45, bottom: 1.0, skin: 0.35 } },
  },
  {
    id: 'modern-quiff',
    name: 'Moderne quiff',
    line: 'Tekstureret løft foran, fadede sider',
    about: 'Mat, adskilt volumen skubbet op foran med lidt bevægelse. Siderne fades kort, så al opmærksomhed ligger på toppen. Tørrer i form på få minutter.',
    price: 375, minutes: 45, upkeep: 'Klip hver 4. uge',
    prompt: 'a modern quiff: the top is about 8–10 cm, blow-dried up and slightly back at the front into textured, matte volume with natural separation; the sides are a short mid fade and the back is tapered short',
    look: { top: 0.46, side: 0.06, peak: 1.35, skew: 0.18, flow: 'back', focus: [0.35, 1.5], len: 0.38, lockW: 0.07, bend: 0.25, jitter: 0.32, gloss: 0.25, fade: { top: 0.18, bottom: 0.82, skin: 0.65 } },
  },
  {
    id: 'slick-back',
    name: 'Slick back',
    line: 'Redt tilbage med let glans, korte sider',
    about: 'Toppen redt tilbage med en let glans, og siderne taget kort med maskine. Skarpt og voksent, og nemt at style med lidt pomade om morgenen.',
    price: 375, minutes: 45, upkeep: 'Siderne hver 3. uge',
    prompt: 'a slicked-back cut: the top is about 10 cm long, combed straight back from the hairline with a medium shine and visible comb lines; the sides and back are clippered short with a clean transition where the longer top meets the short sides',
    look: { top: 0.17, side: 0.035, peak: 0.85, flow: 'back', focus: [0, 0.9], len: 0.7, lockW: 0.09, bend: 0.05, jitter: 0.05, gloss: 0.8, width: 0.9, fade: { top: 0.16, bottom: 0.42, skin: 1 } },
  },
  {
    id: 'buzz',
    name: 'Maskinklip',
    line: 'Én jævn længde over det hele',
    about: 'Klippet kort med maskine overalt, med rene kanter ved ørerne og i nakken. Viser hovedets form og kræver intet om morgenen.',
    price: 220, minutes: 20, upkeep: 'Hver 2.–3. uge',
    prompt: 'a buzz cut: the whole head is clippered to one even very short length (about 6 mm, a number 2 guard), showing the natural hairline and the shape of the head, with clean edged lines around the ears and neck',
    look: { texture: 'stubble', top: 0.055, side: 0.04, peak: 1, flow: 'forward', focus: [0, -2.6], gloss: 0, scalp: 0.75, sideBottom: 0.88 },
  },
  {
    id: 'crew-cut',
    name: 'Crew cut',
    line: 'Kort top børstet op, tilspidsede sider',
    about: 'Den praktiske klassiker: et par centimeter på toppen, lidt længere foran og børstet op, og siderne tilspidset kort. Ser skarp ud uden produkt.',
    price: 300, minutes: 30, upkeep: 'Klip hver 3.–4. uge',
    prompt: 'a classic crew cut: about 2.5–3 cm on top, slightly longer at the front and brushed up, with the sides and back tapered short with clippers and a clean, natural hairline',
    look: { top: 0.13, side: 0.05, peak: 1.15, flow: 'back', focus: [0, 1.4], len: 0.2, lockW: 0.06, bend: 0.12, jitter: 0.3, gloss: 0.2, fade: { top: 0.3, bottom: 0.9, skin: 0.6 } },
  },
  {
    id: 'fringe',
    name: 'Moderne fringe',
    line: 'Blødt pandehår med tekstur og længde',
    about: 'Længde og bevægelse på toppen, der falder frem i et blødt, uregelmæssigt pandehår. Saksklippet hele vejen rundt, så formen vokser pænt ud.',
    price: 375, minutes: 45, upkeep: 'Formes hver 5.–6. uge',
    prompt: 'a modern textured fringe (mop top): about 10–12 cm on top, falling forward into a soft, piecey, slightly uneven fringe that rests on the eyebrows, with scissor-cut sides that cover the tops of the ears and soft natural texture',
    look: { top: 0.3, side: 0.12, peak: 1.0, flow: 'forward', len: 0.45, lockW: 0.07, bend: 0.25, jitter: 0.3, gloss: 0.35, sideBottom: 1.2, fringe: { y: 0.42, jag: 0.06, curve: 0.12 } },
  },
  {
    id: 'mid-length',
    name: 'Mellemlangt flow',
    line: 'Til ørerne, strøget tilbage, løst',
    about: 'Vokset ud til ørerne og strøget væk fra ansigtet med bløde lag, så det bevæger sig og falder på plads af sig selv.',
    price: 360, minutes: 45, upkeep: 'Formes hver 6.–8. uge',
    prompt: 'a mid-length flow: hair grown out to about ear length all over, swept back off the face with loose natural movement, the sides tucked behind the ears and soft layered ends resting at the nape, with a healthy natural finish',
    look: { top: 0.28, side: 0.13, peak: 1.05, taper: 0.16, sideBottom: 1.45, ragged: 0.2, flow: 'flow', len: 0.62, lockW: 0.08, bend: 0.32, jitter: 0.24, gloss: 0.55, hairline: -0.02 },
  },
];

// withReference: a photo of the cut (public/looks/ref/<id>.jpg) is sent as the
// second image, so the model copies that exact cut instead of reading a description.
export function buildPrompt(style, color, withReference = false) {
  if (withReference) {
    const colour = color?.prompt
      ? `Colour the new hair ${color.prompt}, natural-looking with realistic dimension.`
      : 'Keep the customer’s own natural hair colour from image 1, not the colour of the hair in image 2.';
    return [
      `Image 1 is a photo of a barbershop customer. Image 2 is a reference photo of the haircut they chose (${style.prompt}).`,
      'Edit image 1 so the customer has exactly the haircut from image 2: the same shape, length, volume, texture, parting, fringe and fade, and the same length on the sides and back, fitted naturally to the customer’s own head shape and hairline.',
      colour,
      'Take nothing else from image 2: not the model’s face, facial hair, skin, clothing, background or lighting.',
      'Change only the hair on the customer’s head. Keep the face, facial features, eyes, eyebrows, nose, mouth, skin tone, skin texture, facial hair, ears, expression, head angle, clothing, background, lighting and framing of image 1 exactly as they are. The customer must stay clearly recognisable as the same individual.',
      'The result should look like a real photograph taken right after a professional barber finished the cut, with realistic hair density and light and shadows that match image 1. Do not retouch or beautify the face, add accessories, or add text.',
    ].join(' ');
  }
  const colour = color?.prompt
    ? `Colour the new hair ${color.prompt}, natural-looking with realistic dimension.`
    : 'Keep the person’s natural hair colour.';
  return [
    `Edit this photo so the person has a new haircut: ${style.prompt}.`,
    colour,
    'Change only the hair on the head. Keep the face, facial features, eyes, eyebrows, nose, mouth, skin tone, skin texture, facial hair, ears, expression, head angle, clothing, background, lighting and framing exactly as they are in the original photo. The person must stay clearly recognisable as the same individual.',
    'The result should look like a real photograph taken right after a professional barber finished the cut: clean lines, realistic hair texture and density, a natural hairline that follows the person’s own, and light and shadows that match the original photo. Do not retouch or beautify the face, add accessories, or add text.',
  ].join(' ');
}

export function formatPrice(amount) {
  return `${amount} ${SHOP.currency}`;
}
