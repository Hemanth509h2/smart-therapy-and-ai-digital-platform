// Card copy for each module: a one-line blurb, the skill it targets, a typical
// run length, and which therapeutic approach it draws on. Used by the Modules
// page and the in-session module picker.

export type Approach = 'CBT' | 'DBT';

// Card copy, the skill each module targets, a typical run length, and which
// therapeutic approach it draws on (drives the CBT / DBT filters).
export type ModuleDetails = { blurb: string; focus: string; minutes: string; approaches?: Approach[] };

export const MODULE_DETAILS: Record<string, ModuleDetails> = {
  'word-building': { blurb: 'Construct words from letters and sounds.', focus: 'Language', minutes: '5–10' },
  'whack-a-mole-math': { blurb: 'Math facts practice through whack-a-mole gameplay.', focus: 'Attention', minutes: '5–10' },
  'pixel-art-coding': { blurb: 'Learn coding basics through pixel art creation.', focus: 'Creativity', minutes: '10–15' },
  'bubble-splash': { blurb: 'Pop bubbles to practice letter-number recognition.', focus: 'Visual Processing', minutes: '5–10' },
  'n-back-challenge': { blurb: 'Dual n-back working memory training.', focus: 'Working Memory', minutes: '10–15' },
  maze: { blurb: 'Navigate mazes to build focus and planning.', focus: 'Planning', minutes: '10–15' },
  'simon-says': { blurb: 'Follow pattern sequences with increasing difficulty.', focus: 'Inhibitory Control', minutes: '5–10' },
  '5-4-3-2-1-grounding': { blurb: 'Sensory grounding exercise for anxiety management.', focus: 'Grounding', minutes: '5–10', approaches: ['DBT'] },
  'emotional-charades': { blurb: 'Identify and express emotions through play.', focus: 'Emotional Literacy', minutes: '10–15' },
  'virtual-box-popping': { blurb: 'Pop boxes to release built-up tension safely.', focus: 'Tension Release', minutes: '5–10', approaches: ['DBT'] },
  'drag-drop-sorting': { blurb: 'Sort objects by shape, colour and category.', focus: 'Cognitive Skills', minutes: '5–10' },
  'social-story-sequencing': { blurb: 'Put everyday social stories in the right order.', focus: 'Social Skills', minutes: '10–15' },
  'virtual-shop': { blurb: 'Practise everyday shopping and handling money.', focus: 'Life Skills', minutes: '10–15' },
  'emotion-wheel': { blurb: 'Explore and name the full spectrum of emotions.', focus: 'Emotion Awareness', minutes: '5–10', approaches: ['DBT'] },
  'calm-mind': { blurb: 'Watch thoughts float away: on a river, across the sky, out to sea or up from a meadow.', focus: 'Defusion (ACT)', minutes: '10–15' },
  'thought-challenger': { blurb: 'Challenge and reframe unhelpful thoughts.', focus: 'Cognitive Restructuring', minutes: '10–15', approaches: ['CBT'] },
  'micro-quest-board': { blurb: 'Complete small, achievable therapeutic quests.', focus: 'Behavioural Activation', minutes: '10–15', approaches: ['CBT'] },
  'values-card-sort': { blurb: 'Sort and prioritise personal values.', focus: 'Values (ACT)', minutes: '10–15' },
  'worry-vault': { blurb: 'Lock worries away until a scheduled worry time.', focus: 'Worry Time', minutes: '5–10', approaches: ['CBT'] },
  'facts-vs-feelings': { blurb: 'Separate what happened from how it felt.', focus: 'Reality Testing', minutes: '5–10', approaches: ['CBT'] },
  'story-choice-adventure': { blurb: 'Learn about consequences through interactive choices.', focus: 'Decision Making', minutes: '10–15' },
  'emotion-detective': { blurb: 'Work out how others feel in real-life situations.', focus: 'Empathy', minutes: '10–15' },
  'build-together': { blurb: 'Combine what you each know to build something.', focus: 'Collaboration', minutes: '10–15' },
  'treasure-quest': { blurb: 'Interactive 3D clue hunt — follow clues and explore Grandmother’s study room to find the hidden chest.', focus: '3D Exploration & Communication', minutes: '10–15' },
};
