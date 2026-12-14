// Self-hosted web fonts (SIL Open Font License 1.1, via @fontsource). They
// register the same family names the CSS and inline styles already use
// ("DM Sans", "DM Serif Display", "Manrope", "Sora"), and are served from this
// site, so loading a page sends nothing to Google's font CDN. The browser only
// downloads the weights and character sets a page actually uses.
//
// Weights are limited to the ones the styles ask for: 300 is only used with
// the display face (Sora: .phead__title, .hero__title, .stat__num,
// .plan__price), so DM Sans ships without it. Add a weight back here before
// using it (font-light, font-weight: 300) with another family, or the browser
// will fake it from the nearest weight.
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/400-italic.css';
import '@fontsource/dm-sans/500.css';
import '@fontsource/dm-sans/600.css';
import '@fontsource/dm-sans/700.css';
import '@fontsource/dm-sans/800.css';
import '@fontsource/dm-sans/900.css';
import '@fontsource/dm-serif-display/400.css';
import '@fontsource/dm-serif-display/400-italic.css';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/500.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import '@fontsource/manrope/800.css';
import '@fontsource/sora/300.css';
import '@fontsource/sora/400.css';
import '@fontsource/sora/500.css';
import '@fontsource/sora/600.css';
