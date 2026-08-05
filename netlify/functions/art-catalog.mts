// Server-side source of truth for what a piece costs and how it ships.
// The checkout page only ever sends a pieceId — never a price — so a
// tampered request can't change what gets charged. Add a new piece here
// before linking a "Buy" button to it on the site.
//
// Prices and dimensions pulled directly from the live art.html page.
//
// shippingMethod tiers, matching the tags used on the Art page:
//   "parcel"          — standard box/tube, no special handling
//   "freight_blanket" — mid-size/lighter sculpture, blanket-wrapped freight
//   "freight_crated"  — large/heavy/fragile, ships in a wooden crate

export interface ArtCatalogItem {
  pieceId: string;
  pieceName: string;
  priceCents: number;
  dimensions: string;
  shippingMethod: "parcel" | "freight_blanket" | "freight_crated";
}

export const ART_CATALOG: Record<string, ArtCatalogItem> = {
  "illuminated-forms-1": {
    pieceId: "illuminated-forms-1",
    pieceName: "Illuminated Forms I: Shadow and Light",
    priceCents: 650000,
    dimensions: "Reclaimed steel, backlit, 44 x 26 x 5 in",
    shippingMethod: "freight_blanket",
  },
  "illuminated-forms-2": {
    pieceId: "illuminated-forms-2",
    pieceName: "Illuminated Forms II: Vanity",
    priceCents: 650000,
    dimensions: "Hand-carved, cast, backlit, no reflection",
    shippingMethod: "freight_blanket",
  },
  "illuminated-forms-3": {
    pieceId: "illuminated-forms-3",
    pieceName: "Illuminated Forms III: Resonance",
    priceCents: 320000,
    dimensions: "Reclaimed wood, backlit, 60 x 12 x 4 in",
    shippingMethod: "freight_blanket",
  },
  "illuminated-forms-4": {
    pieceId: "illuminated-forms-4",
    pieceName: "Illuminated Forms IV: Vanity's Echo",
    priceCents: 480000,
    dimensions: "Wood, steel, LED, freestanding, 12 x 12 x 48 in",
    shippingMethod: "freight_blanket",
  },
  "illuminated-forms-5": {
    pieceId: "illuminated-forms-5",
    pieceName: "Illuminated Forms V: Vanity's Curves",
    priceCents: 180000,
    dimensions: "Reclaimed wood, backlit, 12 x 60 x 4 in",
    shippingMethod: "freight_blanket",
  },
  "fire-in-the-sky": {
    pieceId: "fire-in-the-sky",
    pieceName: "Fire in the Sky",
    priceCents: 1150000,
    dimensions: "Acrylic, 4-panel, 22 x 120 in",
    shippingMethod: "freight_crated",
  },
  "atoll": {
    pieceId: "atoll",
    pieceName: "Atoll",
    priceCents: 850000,
    dimensions: "Acrylic on canvas, 36 x 96 in",
    shippingMethod: "freight_crated",
  },
  "sexy": {
    pieceId: "sexy",
    pieceName: "Sexy",
    priceCents: 750000,
    dimensions: "Welded stainless steel, burnished, custom pedestal",
    shippingMethod: "freight_crated",
  },
  "capulin-stone-table-1": {
    pieceId: "capulin-stone-table-1",
    pieceName: "Capulin Stone Table No. 1",
    priceCents: 380000,
    dimensions: "Iron sandstone, hand-fabricated steel, 24H x 28L x 12W in, approx. 200 lbs",
    shippingMethod: "freight_crated",
  },

  // The Chopper (price on request) and Capulin Sunset No. 1 (silent auction)
  // intentionally have no entry here — they stay on the Inquire/Auction Info
  // flow rather than getting an instant "Buy" button.

  // --- Prairie Relics & Abandoned Mainstreet originals -------------------
  // 8x8 signed, framed watercolor originals on 140lb archival watercolor
  // paper. Small/light enough to ship parcel with cost baked into price,
  // no separate freight quote needed. Starting with 4 pieces live; more
  // added manually here as they're ready — intentionally NOT listing every
  // piece in the print series at once, to keep "original available" a real
  // signal rather than implying unlimited stock.
  "original-gano-elevator": {
    pieceId: "original-gano-elevator",
    pieceName: "Gano Elevator (Original)",
    priceCents: 55000,
    dimensions: "Watercolor on 140lb archival watercolor paper, 8 x 8 in, signed, framed",
    shippingMethod: "parcel",
  },
  "original-international-truck": {
    pieceId: "original-international-truck",
    pieceName: "International Truck (Original)",
    priceCents: 55000,
    dimensions: "Watercolor on 140lb archival watercolor paper, 8 x 8 in, signed, framed",
    shippingMethod: "parcel",
  },
  "original-left-behind": {
    pieceId: "original-left-behind",
    pieceName: "Left Behind (Blue Shoe) (Original)",
    priceCents: 55000,
    dimensions: "Watercolor on 140lb archival watercolor paper, 8 x 8 in, signed, framed",
    shippingMethod: "parcel",
  },
  "original-phillips-66": {
    pieceId: "original-phillips-66",
    pieceName: "Phillips 66 Station (Original)",
    priceCents: 55000,
    dimensions: "Watercolor on 140lb archival watercolor paper, 8 x 8 in, signed, framed",
    shippingMethod: "parcel",
  },
};
