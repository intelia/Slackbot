"use strict";

// Product wording the AI parser kept getting wrong, built from CSR
// hand-corrections in Slack (1–22 Dec 2026: what the CSR typed → the product
// a CSR had to pick by hand). Appended to the AI segmenter's system prompt.
// Edit freely — one line per confusion, most frequent first. Names on the
// right must be exact catalogue names.

const GENERAL_RULES = [
  'Bread sizes are mini, midi, regular, maxi and extra large. When the customer gives one of these sizes (or a price that fits a bread size), the item is the BREAD of that flavour, never the cake. Cakes ("... Cake") only come in inch sizes (6", 8", 10", 12", 14") — pick a cake only when the text says "cake" or gives an inch size.',
  'Never pick a special-purpose variant unless the customer\'s text literally says so: anything with "Staff" / "STAFF PRICE", "Discounted", "Loyalty", "Complimentary", "Giveaway", "Gluten Free", "Low Sugar", "Mini Set", "Set of", "Box", or a size baked into the name (e.g. "Banana Midi", "Banana x Plantain Regular", "Carrot x Raisins Mini", "Chocolate Brownie Mini", "Coconut x orange x banana regular"). For an ordinary "banana midi", use "Banana Bread" with sizeToken "midi".',
  'A size written next to the product (mini/midi/regular/maxi/extra large, 25cl/50cl/1l) goes in sizeToken — never into productPhrase.',
  'Keep the distinguishing word the customer wrote: "jollof" vs "fried", "waffle" vs "bread", "cookies" vs "bread", "pancake" vs "waffle". Never swap one for the other.',
];

// [customer wording, catalogue product, optional note]
const CONFUSIONS = [
  ['banana / classic / classic banana / plain banana / banana loaf / mini bread / plain (with a bread size or price)', 'Banana Bread'],
  ['banana coconut / coconut banana / cocobanana (not waffle)', 'Banana x Coconut Bread'],
  ['coconut (with a bread size or price)', 'Coconut Bread'],
  ['orange (not waffle)', 'Orange Bread'],
  ['orange choc', 'Orange x Choc Bread'],
  ['carrot (with a bread size or price, e.g. carrot 2100)', 'Carrot Bread', 'not Carrot x Coconut Waffle, not Carrot x Raisins Mini'],
  ['oreos / oreo (with a bread size, or ₦2,300 / ₦5,900 / ₦8,200)', 'Banana x Oreos Bread', '"Oreo Cookies" / "Mini Oreo Cookies" only when the text says cookies'],
  ['white choc / white chocolate', 'Banana x White Choc', 'the bread — not a doughnut, not a "Discounted" item'],
  ['double choc / double chocolate (with a bread size or price)', 'Double Choc', 'not Double Choc Cake, not Chocolate Brownie Mini'],
  ['quadri choc / quadri chocolate / quadric choc (with a bread size or price)', 'Quadri Choc', 'Quadric Chocolate Cake only for "cake" or an inch size'],
  ['triple choc / triple chocolate', 'Triple Chocolate Banana Goodness'],
  ['chunk bread / choc chunk(s)', 'Banana x Choc Chunks'],
  ['banana raisins', 'Banana x Raisins Bread'],
  ['zobo (any wording, any size: 25cl / 50cl / 1L)', 'Fruity Zobo', 'ALWAYS Fruity Zobo — never Pineapple x Ginger Juice, whatever the size or price'],
  ['pinger / pineapple ginger (any size)', 'Pineapple x Ginger Juice', '"Pinger pouch 25CL" only when the text says pouch'],
  ['eco jollof / winners jollof', 'Eco/Winners Jollof Rice'],
  ['eco fried / winners fried / winner pack', 'Eco/Winners Fried Rice'],
  ['eco half half / eco jollof and fried', 'Eco/Winners Half Jollof x Half Fried ( 2 Packs Upward )'],
  ['jumbo jollof', 'Jumbo Jollof Rice', 'jumbo fried → Jumbo Fried Rice; keep the word the customer wrote'],
  ['super jollof', 'Super Jollof Rice', 'super fried → Super Fried Rice'],
  ['coconut banana waffle(s) / banana coconut waffle(s) / coconut x banana waffle', 'Banana x coconut waffles', 'the "x turkey" version only when turkey is written; not Coconut Waffles'],
  ['buttermilk waffle(s)', 'Buttermilk Waffle', '"With 2 Sausages" only when sausages are written'],
  ['buttermilk pancake(s)', 'Buttermilk Pancake', '"with 2 sausages" only when sausages are written'],
  ['white rice and turkey sauce / white rice shredded turkey', 'White Rice x Shredded Turkey Sauce'],
  ['white rice ofada sauce', 'White Rice x Ofada Rice sauce'],
  ['peppered turkey', 'Turkey'],
  ['grilled chicken salad', 'Grilled Chicken Salad', 'not Spicy Smoked Chicken Salad'],
  ['sandwich combo', 'Sandwich Combo Meal'],
];

function buildConfusionsPrompt() {
  return (
    '\n\nPRODUCT MATCHING RULES (learned from staff corrections — follow these strictly):\n' +
    GENERAL_RULES.map((r) => `- ${r}`).join('\n') +
    '\n\nCOMMON CUSTOMER WORDING → CATALOGUE PRODUCT:\n' +
    CONFUSIONS.map(([from, to, note]) => `- "${from}" → "${to}"${note ? ` (${note})` : ''}`).join('\n')
  );
}

module.exports = { buildConfusionsPrompt, CONFUSIONS, GENERAL_RULES };
