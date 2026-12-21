import type { Brief, ContentDraft, Strategy } from './schemas';

/** The English copy of the made-up practice project (see demo-content.ts). Same numbers, same shape. */
export const DEMO_NAME_EN = 'Practice project: home meals';

export const DEMO_BRIEF_EN: Brief = {
	product: 'Home-cooked meal subscription',
	what: 'Ready home-cooked meals delivered every day to the office or home, on a weekly subscription.',
	buyer: 'Office workers in Cairo and Giza who have no time to cook.',
	priceMinor: 120_000,
	costMinor: 78_000,
	country: 'Egypt: Cairo and Giza',
	countryCodes: ['EG'],
	monthlyBudgetMinor: 900_000,
	saleHappensOn: 'chat',
	saleLink: 'https://example.com/meals',
	assets: ['facebook', 'instagram'],
	proof: '',
	tone: 'egyptian',
};

export const DEMO_RESEARCH_EN = [
	{ kind: 'competitor', title: 'Practice competitor A', body: 'Monthly plans only. No short trial, and the price is not on the page.', source_url: null },
	{ kind: 'competitor', title: 'Practice competitor B', body: 'Diet meals. It is all about calories and nothing about taste.', source_url: null },
	{ kind: 'competitor', title: 'Practice competitor C', body: 'Fast delivery at lower prices, but the menu keeps repeating.', source_url: null },
	{ kind: 'pain', title: 'No time to cook after work', body: 'Gets home late, orders takeaway, then regrets the money.', source_url: null },
	{ kind: 'pain', title: 'Restaurant food is heavy', body: 'Wants food that feels home-made and light during the work day.', source_url: null },
	{ kind: 'objection', title: 'Worried the taste will not be good', body: 'Needs to try it without committing to a whole month.', source_url: null },
	{ kind: 'objection', title: 'Not sure delivery will be on time', body: 'Needs to know the exact time, and what happens if it is late.', source_url: null },
] as const;

const day = (n: number, title: string, detail: string, tab: Strategy['plan'][number]['tab']) => ({ day: n, title, detail, tab });

export const DEMO_STRATEGY_EN: Strategy = {
	summary: 'Start with one channel and a one-week trial offer, and measure how many chats turn into subscriptions before raising the budget.',
	persona: {
		label: 'The busy employee',
		who: 'Aged 25 to 40, works in Cairo or Giza, and gets home after 6.',
		pains: ['No time to cook', 'Spending on takeaway', 'Heavy food during work'],
		wants: ['Home-made food', 'A fixed delivery time', 'A clear price up front'],
		objections: ['I will not like the taste', 'Delivery will be late', 'I do not want to commit for a month'],
	},
	promise: 'Home-made food delivered on time, without standing in the kitchen.',
	offer: { headline: 'Try one week, no monthly commitment', includes: ['5 meals', 'A menu you choose yourself', 'Delivery at a fixed time'], next_step: 'Send the word "menu" on WhatsApp' },
	channels: {
		chosen: [{ name: 'Facebook and Instagram ads for WhatsApp messages', why: 'Customers ask a lot before the first order, and the sale happens in the chat anyway.' }],
		later: [
			{ name: 'TikTok', why: 'Needs new videos every week. We come back to it once we have an ad that sells.' },
			{ name: 'Google Ads', why: 'Needs a ready website. For now the sale happens on WhatsApp.' },
		],
	},
	funnel: [
		{ stage: 'Sees', what: 'A short video of the meal being prepared', metric: 'Click rate' },
		{ stage: 'Asks', what: 'A WhatsApp message with the menu and price', metric: 'Cost per chat' },
		{ stage: 'Tries', what: 'A one-week subscription', metric: 'Cost per sale' },
		{ stage: 'Stays', what: 'A message on day five with a renewal offer', metric: 'Renewal rate' },
	],
	budget: {
		note: 'The first week is for learning. We do not judge the result before there is enough data.',
		split: [
			{ name: 'Message ads', pct: 80, why: 'These bring in new customers.' },
			{ name: 'Testing a new ad', pct: 20, why: 'So we have a backup if the first one tires.' },
		],
	},
	target: { metric: 'New subscriptions in 30 days', value: 'Estimate: 30 to 45 subscriptions', assumption: 'If a subscription keeps costing 200 to 300 EGP, with a 9,000 EGP budget.' },
	plan: [
		day(1, 'Check the price and cost', 'Make sure the cost includes delivery and packaging.', 'project'),
		day(2, 'Read the problems and objections', 'Add a problem you really heard from a customer.', 'project'),
		day(3, 'Approve the promise and offer', 'Edit any sentence that does not sound like you.', 'plan'),
		day(4, 'Film 3 videos on your phone', 'Each 15 seconds, in the same kitchen.', 'content'),
		day(5, 'Review the ad texts', 'Approve two with different ideas.', 'content'),
		day(6, 'Prepare the first WhatsApp reply', 'Menu, price and delivery time in one message.', 'content'),
		day(7, 'Connect the ad account read-only', 'Without any spending permission.', 'connect'),
		day(8, 'Set the spending cap', 'Daily and monthly, and inside Meta too.', 'connect'),
		day(9, 'Prepare the campaign', 'One goal, one audience and two ads.', 'campaigns'),
		day(10, 'Review and start', 'Read the whole approval screen.', 'campaigns'),
		day(11, 'Answer messages fast', 'First reply within 15 minutes.', 'leads'),
		day(12, 'Record your leads', 'Everyone who contacted you goes on the board.', 'leads'),
		day(13, 'Do not touch the campaign', 'It is still learning.', 'learn'),
		day(14, 'Look at the four numbers', 'Spend, chats, sales and profit.', 'results'),
		day(15, 'Write down reasons for no', 'From the last 10 chats.', 'leads'),
		day(16, 'Improve the first reply', 'Answer the most common reason for no.', 'content'),
		day(17, 'Review the recommendation', 'Accept or decline and write why.', 'results'),
		day(18, 'Prepare a backup ad', 'Change only the first line.', 'content'),
		day(19, 'Follow up with silent leads', 'One message only, politely.', 'leads'),
		day(20, 'Post a kitchen photo', 'No direct selling.', 'content'),
		day(21, 'Weekly report', 'Read it in 5 minutes.', 'results'),
		day(22, 'Offer renewal', 'To those who finished their week.', 'leads'),
		day(23, 'Compare the two ads', 'If there is enough data.', 'results'),
		day(24, 'Raise or hold', 'At most 20% at a time.', 'campaigns'),
		day(25, 'Ask for honest feedback', 'Ask permission before publishing any quote.', 'leads'),
		day(26, 'Lesson: when to stop an ad', 'Two minutes.', 'learn'),
		day(27, 'Film a new batch', '3 videos with a new idea.', 'content'),
		day(28, 'Weekly report', 'Compare with last week.', 'results'),
		day(29, 'Write what you learned', '3 lines in the lessons log.', 'results'),
		day(30, 'Next month\'s plan', 'Make a new version of the plan.', 'plan'),
	],
};

const piece = (kind: ContentDraft['kind'], angle: string, title: string, body: string, headline: string | null, cta: string | null, scenes: ContentDraft['scenes'] = null): ContentDraft => ({ kind, angle, title, body, headline, cta, scenes });

export const DEMO_CONTENT_EN: ContentDraft[] = [
	piece('ad_copy', 'Time', 'Ad: home late?', 'Back from work at 7 and still wondering what to eat?\nHome-made food delivered on time, from a menu you choose.\nTry one week with no monthly commitment.', 'A week of home food', 'Send "menu"'),
	piece('ad_copy', 'Money', 'Ad: the weekly sum', 'Add up what you spend on takeaway in a week.\nCompare it with 5 home-made meals delivered to your desk for 1,200 EGP.\nDelivery included.', '5 meals for 1,200 EGP', 'Get the menu'),
	piece('ad_copy', 'Fear of commitment', 'Ad: try first', 'Do not want to commit for a month before trying? Fair enough.\nStart with one week. Like it? Keep going. Not for you? That is fine.', 'Start with a week', 'Message us on WhatsApp'),
	piece('video_script', 'From the kitchen', 'Video: from the pot to your desk', 'A 20-second phone video, no loud music.', null, 'Send "menu"', [
		{ seconds: '0-3', visual: 'A pot lid opens with steam rising', voice: 'This is your lunch tomorrow.' },
		{ seconds: '3-10', visual: 'Packing step by step', voice: 'Cooked in the morning, packed as soon as it cools.' },
		{ seconds: '10-16', visual: 'The box on a desk', voice: 'And it reaches you before lunchtime.' },
		{ seconds: '16-20', visual: 'Project name and WhatsApp number', voice: 'Send the word menu.' },
	]),
	piece('video_script', 'Taste objection', 'Video: why the food never repeats', 'A 15-second video showing 5 different meals.', null, 'See this week\'s menu', [
		{ seconds: '0-3', visual: '5 boxes side by side', voice: '5 days, 5 different meals.' },
		{ seconds: '3-12', visual: 'A close-up of each meal', voice: 'And you choose them.' },
		{ seconds: '12-15', visual: 'WhatsApp number', voice: 'Ask for this week\'s menu.' },
	]),
	piece('post', 'Behind the scenes', 'Post: our day starts at 6 am', 'The first thing that happens every day: the vegetables arrive and are washed before any pot goes on the stove.\nWhat would you like to see from the kitchen next time?', null, 'Tell us in the comments'),
	piece('post', 'Question', 'Post: a meal every week', 'If you could pick one meal to be on the menu every week, what would it be?', null, 'Write your meal'),
	piece('image_brief', 'Product', 'Picture: lunch box on the desk', 'An open box on an ordinary office desk, window light, a glass of water beside it. Real food from our kitchen, no stock photos. Leave empty space at the top for the headline.', null, null),
	piece('landing', 'Offer', 'Page: try a week', 'Headline: Home-made food, delivered on time\nBelow: 5 meals a week, from a menu you choose.\nPrice: 1,200 EGP including delivery.\nHow it works: 1) Pick the menu. 2) Set the address and time. 3) It arrives every day.\nFAQ: Can I stop? Yes, week by week.', 'Home-made food, delivered on time', 'Get the menu'),
	piece('whatsapp', 'First reply', 'WhatsApp: the first reply', 'Hello! Here is this week\'s menu. The price is 1,200 EGP for 5 meals including delivery.\nWould you like delivery to work or home?', null, 'Choose the address'),
	piece('whatsapp', 'Follow-up', 'WhatsApp: follow-up after two days', 'Hello, a reminder about this week\'s menu. If anything about the price or delivery is unclear, just ask.\nAnd if now is not a good time, no problem.', null, 'Ask me'),
	piece('email', 'Renewal', 'Email: your week is over', 'Hello,\nYour first week is over. If you would like to continue, next week\'s menu is ready.\nIf there was anything you did not like, reply to this email and tell us.', 'Next week\'s menu', 'Choose the menu'),
];
