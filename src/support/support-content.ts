import { ContactReason } from '../generated/prisma/client.ts';
import { PrismaClient } from '../generated/prisma/client.ts';

/**
 * The demo company's support playbook: one reply per situation, each in three wordings, and the
 * policies behind them. Fictional, written for this project. Placeholders in braces are filled
 * from the customer's records; one the records cannot fill is left marked for the agent.
 */
export const SITUATIONS = {
  'wismo-in-transit': 'Package on its way',
  'wismo-delivered': 'Carrier says delivered',
  'wismo-lost': 'Package lost or returned, not replaced yet',
  'wismo-replaced': 'Package lost or returned, replacement on its way',
  'wismo-not-yet': 'Book not shipped yet, goes with the next box',
  'stock-delay': 'Waiting for stock',
  'address-needed': 'Shipment held by an incomplete address',
  damaged: 'Book arrived damaged',
  'wrong-item': 'Wrong book in the box',
  'billing-failed': 'Card declined',
  'billing-explain': 'Question about a charge',
  cancel: 'Wants to cancel',
  'address-change': 'Wants to change the address',
  product: 'Question about the books or the club',
  generic: 'Anything else',
} as const;
export type Situation = keyof typeof SITUATIONS;

const OPEN = ['Hi {first_name}, thanks for reaching out!', 'Hello {first_name}, thank you for writing to us.', 'Hi {first_name}, thanks for getting in touch.'];
const CLOSE = [
  'Anything else, just reply here and we will take care of it.',
  'If there is anything else we can do, just let us know.',
  'We are here if you need anything else.',
];
const wrap = (bodies: [string, string, string]) => bodies.map((b, i) => `${OPEN[i]}\n\n${b}\n\n${CLOSE[i]}`);

export const TEMPLATES: Record<Situation, string[]> = {
  'wismo-in-transit': wrap([
    'Your {club} box left on {shipped_on} with {carrier} and is on its way. You can follow it here: {tracking}.',
    'Good news: your box shipped on {shipped_on}. The {carrier} tracking number is {tracking}, and it updates as the package moves.',
    'Your package is with {carrier} since {shipped_on}. Tracking: {tracking}. Deliveries usually take a few business days from there.',
  ]),
  'wismo-delivered': wrap([
    '{carrier} shows your box ({tracking}) as delivered on {delivered_on}. Could you check with neighbors or your building\'s front desk? If it does not turn up in two days, tell us and we will send it again.',
    'According to {carrier}, the package ({tracking}) was delivered on {delivered_on}. Sometimes it is left in a safe spot or with a neighbor. If you cannot find it, reply and we will sort it out.',
    'The tracking ({tracking}) says delivered on {delivered_on}. Please take a look around the delivery area and with neighbors; if it is not there, we will make it right.',
  ]),
  'wismo-lost': wrap([
    'I am sorry: {carrier} lost your package ({tracking}). I am sending your books again today and will share the new tracking number as soon as it is ready.',
    '{carrier} could not deliver your box ({tracking}). We will ship it again at no cost to you, and I will send you the new tracking number.',
    'Your package ({tracking}) did not make it. That is on us to fix: a new box is going out, and you will get its tracking number by e-mail.',
  ]),
  'wismo-replaced': wrap([
    'The first package was lost by the carrier, so we already sent your books again. The new tracking number is {replacement_tracking}.',
    'We noticed the carrier lost your box and shipped a replacement. You can follow it here: {replacement_tracking}.',
    'A replacement is already on its way after the carrier lost the first package. Tracking: {replacement_tracking}.',
  ]),
  'wismo-not-yet': wrap([
    '{book} has not shipped yet: it goes out with the next {club} box, and you will get the tracking number by e-mail the day it leaves.',
    'Your copy of {book} is set aside for you and leaves with the next box. The tracking number is e-mailed as soon as it ships.',
    '{book} is reserved for you and ships with the next {club} box. We will e-mail you the tracking number when it goes out.',
  ]),
  'stock-delay': wrap([
    'We are waiting for more copies of {book}. As soon as they arrive, yours ships first in line, and the rest of your books are not held back.',
    '{book} is on its way to our warehouse. Your copy is reserved and leaves as soon as it arrives; we will e-mail the tracking number.',
    'We had a stock issue with {book}. You are on the list for the next copies, and we will send it as soon as they arrive.',
  ]),
  'address-needed': wrap([
    'Your box is ready, but the address we have is missing some details, so the carrier cannot take it. Could you reply with your full address, including the apartment number and ZIP code?',
    'We are holding your package because the address looks incomplete. Please send us the full address and it ships right away.',
    'To ship your books we need a complete address. Could you confirm the street, number, apartment and ZIP code?',
  ]),
  damaged: wrap([
    'I am sorry {book} arrived damaged. Could you send us a photo? A new copy goes out as soon as we see it.',
    'That should not have happened. Please reply with a photo of the damage and we will ship a new copy of {book}.',
    'Sorry about the damaged copy of {book}. A quick photo is all we need to send you a new one.',
  ]),
  'wrong-item': wrap([
    'I am sorry you received the wrong book. The right one, {book}, is going out to you, and there is no need to return the other one.',
    'We sent you the wrong title, our mistake. {book} is on its way, and you can keep the extra copy or pass it on.',
    'Sorry for the mix-up! We are sending {book} now. No need to send anything back.',
  ]),
  'billing-failed': wrap([
    'Your last payment for {club} was declined by the bank. You can update the card in your account; we also try again automatically over the next few days.',
    'The card on file was declined for your {plan} plan. Updating it in your account settles it, and your next box ships as usual.',
    'We could not charge your card this time. Please check the card details in your account; we will retry automatically.',
  ]),
  'billing-explain': wrap([
    'The charge is your {plan} {club} plan, paid through {paid_through}.',
    'That payment is for your {club} subscription ({plan}). Your plan is paid through {paid_through}.',
    'This charge covers your {plan} plan for {club}, which is paid through {paid_through}.',
  ]),
  cancel: wrap([
    'Your {club} subscription is canceled. You will not be charged again, unless you set up a new subscription. Any box already paid for still ships.',
    'Done: your {plan} plan is canceled and there will be no further charges, unless you set up a new subscription. Thank you for reading with us.',
    'I have canceled your subscription. No more charges will be made, unless you set up a new subscription. Books already paid for will still arrive.',
  ]),
  'address-change': wrap([
    'Your address is updated. Packages that have not left yet will go to the new address.',
    'Thanks, the new address is saved. Everything that ships from now on goes there.',
    'All set: we changed your shipping address for upcoming boxes.',
  ]),
  product: wrap([
    'Great question! {club} sends one book per cycle, chosen by our editors. Your plan is {plan}.',
    'Each {club} cycle brings one title picked by the club. You are on the {plan} plan.',
    'Happy to help: {club} ships one curated book per cycle, and your plan is {plan}.',
  ]),
  generic: wrap(['Thank you for your message. [check: write the answer]', 'Thanks for writing. [check: write the answer]', 'Thank you for the message. [check: write the answer]']),
};

export const RULES: { code: string; title: string; body: string; tags: string[] }[] = [
  { code: 'NO-DATES', title: 'Never promise a date we do not control', body: 'Do not promise when a restock arrives or when a future title ships. Say it ships as soon as it arrives, and that the tracking number is e-mailed.', tags: ['stock-delay', 'wismo-not-yet', 'product'] },
  { code: 'DELIVERED-WAIT', title: 'Delivered but not found: wait two days, then resend', body: 'When the carrier says delivered, ask the customer to check neighbors and safe spots. If it does not appear in two days, send it again from Shipments (cause: lost by the carrier).', tags: ['wismo-delivered'] },
  { code: 'LOST-RESEND', title: 'Lost or returned by the carrier: resend at no cost', body: 'A package lost or returned by the carrier is sent again at no cost to the customer. Check that the address is valid first, or the replacement comes back too.', tags: ['wismo-lost', 'wismo-replaced'] },
  { code: 'DAMAGED-PHOTO', title: 'Damaged book: a photo, then a new copy', body: 'Ask for a photo, then send again only the damaged book (Shipments, Send again, cause: damaged in transit). The customer keeps the damaged copy.', tags: ['damaged'] },
  { code: 'WRONG-KEEP', title: 'Wrong book: send the right one, no return', body: 'Ship the right title. The customer keeps the wrong one: a return costs more than the book.', tags: ['wrong-item'] },
  { code: 'SPLIT-PACKAGE', title: 'Do not hold a box for one missing book', body: 'If one book of a package is out of stock, send the others now (New package, leave the missing one out). It stays owed and goes in the next box when copies arrive.', tags: ['stock-delay', 'wismo-not-yet'] },
  { code: 'REFUND-MONTHLY', title: 'Monthly plans: no refund once the cycle ships', body: 'Monthly charges are not refunded once the cycle\'s box shipped, except when the delay or the mistake was ours.', tags: ['billing-explain', 'cancel'] },
  { code: 'REFUND-PREPAID', title: 'Prepaid plans: 14 days, nothing shipped', body: 'Yearly, two-year, three-year and patron plans can be refunded within 14 days if no book has shipped yet.', tags: ['billing-explain', 'cancel'] },
  { code: 'NO-MORE-CHARGES', title: 'Say it exactly: no further charges', body: 'When confirming a cancellation, always add "unless you set up a new subscription".', tags: ['cancel'] },
  { code: 'CARD-RETRIES', title: 'Declined card: we retry automatically', body: 'A declined charge is retried automatically over the next days. The customer can update the card in their account; do not take card numbers by e-mail or chat.', tags: ['billing-failed'] },
  { code: 'ADDRESS-PACKED', title: 'Address change after packing', body: 'A box already packed in a batch goes to the old address unless Logistics changes the label: ask Logistics with a 4-hour deadline.', tags: ['address-change', 'address-needed'] },
  { code: 'PATRON-PACK', title: 'Patron plan', body: 'Patrons get the club\'s released books as a pack, plus every cycle add-on included. The pack rides in their next box; a missing title follows when it is restocked.', tags: ['product', 'wismo-not-yet', 'stock-delay'] },
  { code: 'DRAFT-THEN-SEND', title: 'The draft is a start, not the answer', body: 'Read the customer\'s message and the records before sending. Anything the records could not fill stays marked [check: ...]: replace it or remove it.', tags: ['generic'] },
];

/** Fictional customer messages, so the demo's simulated conversations read like real ones. */
export const SAMPLE_MESSAGES: Record<ContactReason, string[]> = {
  WHERE_IS_MY_ORDER: [
    'Hi, I still have not received my book this month. Can you check where it is?',
    'Where is my package? The tracking has not moved in days.',
    'My box was supposed to arrive already. Any news?',
  ],
  DAMAGED: ['The book arrived with the cover torn. Can you send another one?', 'My package came wet and the book is ruined.', 'The corner of the book is crushed, it looks like the box was dropped.'],
  WRONG_ITEM: ['I got a book I did not order, it is not this month\'s pick.', 'There is the wrong book in my box.', 'I received a copy I already own instead of the new one.'],
  BILLING: ['Why was I charged again this month?', 'My card was declined but I have funds. What happened?', 'Can you explain this charge on my statement?'],
  CANCEL_REQUEST: ['Please cancel my subscription.', 'I would like to stop my membership, thanks.', 'How do I cancel? I am reading too slowly to keep up.'],
  ADDRESS_CHANGE: ['I moved, please send the next box to my new address.', 'Can I change my shipping address?', 'I need to update my apartment number.'],
  PRODUCT_QUESTION: ['What is the next book going to be?', 'Do you have the previous books of the club?', 'How does the patron plan work?'],
  OTHER: ['Hi, I have a question about my account.', 'Can someone call me?', 'Just wanted to say I love the club!'],
};

/** Idempotent: rewrites the playbook to this file's version. */
export async function seedSupportContent(prisma: PrismaClient) {
  for (const [key, variants] of Object.entries(TEMPLATES)) {
    const title = SITUATIONS[key as Situation];
    await prisma.replyTemplate.upsert({ where: { key }, create: { key, title, variants }, update: { title, variants } });
  }
  for (const r of RULES) {
    await prisma.policyRule.upsert({ where: { code: r.code }, create: r, update: { title: r.title, body: r.body, tags: r.tags } });
  }
}
