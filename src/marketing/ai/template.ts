import { say } from '../lang';
import type { Brief, Strategy } from './schemas';

type Tab = Strategy['plan'][number]['tab'];

/**
 * A starter plan built from the project details alone, for owners without the assistant.
 * It says only what is true for any small business; the owner edits the rest in the Plan tab.
 */
export function templateStrategy(brief: Brief): Strategy {
	const product = brief.product || say('منتجك', 'your product');
	const buyer = brief.buyer || say('العميل اللي بيشتري منك', 'the person who buys from you');
	const where: Record<string, [string, string]> = {
		chat: [say('إعلانات فيسبوك وإنستجرام لرسايل واتساب', 'Facebook and Instagram ads for WhatsApp messages'), say('البيع عندك بيتم في المحادثة، فالإعلان يودّي العميل للمحادثة على طول.', 'Your sale happens in a chat, so the ad takes the customer straight to the chat.')],
		site: [say('إعلانات فيسبوك وإنستجرام لموقعك', 'Facebook and Instagram ads to your website'), say('البيع عندك على الموقع، فالإعلان يودّي العميل لصفحة الشراء.', 'Your sale happens on the website, so the ad takes the customer to the buying page.')],
		call: [say('إعلانات فيسبوك وإنستجرام لرسايل أو مكالمات', 'Facebook and Instagram ads for messages or calls'), say('البيع عندك بيتم في مكالمة، فأول خطوة إن العميل يكلمك.', 'Your sale happens on a call, so the first step is getting the customer to contact you.')],
		meeting: [say('إعلانات فيسبوك وإنستجرام لرسايل', 'Facebook and Instagram ads for messages'), say('البيع عندك بيتم في مقابلة، فأول خطوة إن العميل يحجز معاك.', 'Your sale happens in a meeting, so the first step is getting the customer to book.')],
	};
	const [channel, why] = where[brief.saleHappensOn] || where.chat;
	const day = (n: number, title: string, detail: string, tab: Tab) => ({ day: n, title, detail, tab });
	return {
		summary: say(`خطة بداية لـ${product}: قناة واحدة، عرض واضح، ونقيس كام عميل بيشتري قبل ما نزود الصرف. عدّل أي جزء مش شبهك.`, `A starter plan for ${product}: one channel, a clear offer, and we measure how many customers buy before spending more. Edit any part that does not fit you.`),
		persona: {
			label: say('العميل الأساسي', 'The main customer'),
			who: buyer,
			pains: [say('بيضيّع وقت أو فلوس على حل مش مناسب', 'Loses time or money on a solution that does not fit')],
			wants: [say('سعر واضح من الأول', 'A clear price up front'), say('رد سريع على أسئلته', 'Quick answers to their questions')],
			objections: [say('مش متأكد إنه يستاهل السعر', 'Not sure it is worth the price'), say('مش عارفك لسه', 'Does not know you yet')],
		},
		promise: brief.what || say(`${product} يحل مشكلة عميلك بطريقة واضحة.`, `${product} solves your customer's problem in a clear way.`),
		offer: { headline: say(`جرّب ${product}`, `Try ${product}`), includes: [say('السعر مكتوب بوضوح', 'The price written clearly'), say('خطوة شراء واحدة سهلة', 'One easy buying step')], next_step: brief.saleHappensOn === 'site' ? say('ادخل على الصفحة واطلب', 'Visit the page and order') : say('ابعت رسالة واسأل', 'Send a message and ask') },
		channels: {
			chosen: [{ name: channel, why }],
			later: [
				{ name: 'TikTok', why: say('محتاج فيديوهات جديدة كل أسبوع. نرجعله لما يبقى عندنا إعلان بيبيع.', 'Needs new videos every week. We come back to it once we have an ad that sells.') },
				{ name: say('إعلانات جوجل', 'Google Ads'), why: say('مناسبة لما الناس تدور على منتجك بالاسم. نجربها بعد أول شهر.', 'Good when people search for your product by name. We try it after the first month.') },
			],
		},
		funnel: [
			{ stage: say('يشوف', 'Sees'), what: say('إعلان قصير بيوضح المشكلة والحل', 'A short ad showing the problem and the solution'), metric: say('نسبة الضغط', 'Click rate') },
			{ stage: say('يسأل', 'Asks'), what: say('رد أول فيه السعر والخطوة الجاية', 'A first reply with the price and the next step'), metric: say('تكلفة العميل المحتمل', 'Cost per lead') },
			{ stage: say('يشتري', 'Buys'), what: say('خطوة شراء واحدة واضحة', 'One clear buying step'), metric: say('تكلفة البيعة', 'Cost per sale') },
			{ stage: say('يرجع', 'Returns'), what: say('رسالة متابعة بعد الشراء', 'A follow-up message after buying'), metric: say('نسبة الشراء تاني', 'Repeat rate') },
		],
		budget: {
			note: say('الأسبوع الأول للتعلم. ما نحكمش على النتيجة قبل ما البيانات تكفي.', 'The first week is for learning. We do not judge the result before there is enough data.'),
			split: [
				{ name: say('الإعلان الأساسي', 'Main ad'), pct: 80, why: say('ده اللي بيجيب العملاء.', 'This brings in customers.') },
				{ name: say('تجربة إعلان جديد', 'Testing a new ad'), pct: 20, why: say('عشان يبقى عندنا بديل لو الأول تعب.', 'So we have a backup if the first one tires.') },
			],
		},
		target: { metric: say('مبيعات في 30 يوم', 'Sales in 30 days'), value: say('تقدير: هنعرفه بعد أول أسبوع فيه أرقام', 'Estimate: known after the first week with numbers'), assumption: say('الرقم بيتحسب من تكلفة البيعة الحقيقية، مش من تخمين.', 'The number comes from your real cost per sale, not a guess.') },
		plan: [
			day(1, say('راجع السعر والتكلفة', 'Check the price and cost'), say('اتأكد إن التكلفة فيها كل حاجة، زي التوصيل والتغليف.', 'Make sure the cost includes everything, like delivery and packaging.'), 'project'),
			day(2, say('اكتب 3 منافسين', 'Write down 3 competitors'), say('سعرهم وإيه اللي بيقولوه في إعلاناتهم.', 'Their price and what their ads say.'), 'project'),
			day(3, say('اكتب مشاكل عملاءك', 'Write your customers\' problems'), say('من كلام سمعته فعلاً، مش من دماغك.', 'From things you actually heard, not guesses.'), 'project'),
			day(4, say('عدّل الخطة دي', 'Edit this plan'), say('غيّر الوعد والعرض لكلامك إنت.', 'Change the promise and offer into your own words.'), 'plan'),
			day(5, say('اكتب أول نص إعلان', 'Write the first ad text'), say('أول سطر هو المشكلة، وبعده الحل والسعر.', 'The first line is the problem, then the solution and price.'), 'content'),
			day(6, say('اكتب نص إعلان تاني بفكرة مختلفة', 'Write a second ad with a different idea'), say('عشان تقارن بينهم.', 'So you can compare them.'), 'content'),
			day(7, say('صوّر صور أو فيديو بالموبايل', 'Take photos or video with your phone'), say('من الحقيقة، من غير صور جاهزة.', 'Real ones, no stock photos.'), 'content'),
			day(8, say('جهّز أول رد على العملاء', 'Prepare your first reply to customers'), say('السعر والخطوة الجاية في رسالة واحدة.', 'Price and next step in one message.'), 'content'),
			day(9, say('اربط حساب الإعلانات للقراءة', 'Connect the ad account read-only'), say('من غير أي صلاحية صرف.', 'Without any spending permission.'), 'connect'),
			day(10, say('حط سقف الصرف', 'Set the spending cap'), say('يومي وشهري.', 'Daily and monthly.'), 'connect'),
			day(11, say('اقرا درس الميزانية', 'Read the budget lesson'), say('3 دقايق.', '3 minutes.'), 'learn'),
			day(12, say('جهّز الحملة', 'Prepare the campaign'), say('هدف واحد وجمهور واحد وإعلانين.', 'One goal, one audience and two ads.'), 'campaigns'),
			day(13, say('راجع وشغّل', 'Review and start'), say('اقرا شاشة الموافقة كلها.', 'Read the whole approval screen.'), 'campaigns'),
			day(14, say('رد على الرسايل بسرعة', 'Answer messages fast'), say('أول رد خلال ربع ساعة.', 'First reply within 15 minutes.'), 'leads'),
			day(15, say('سجّل العملاء', 'Record your leads'), say('كل اللي كلمك ينزل في اللوحة.', 'Everyone who contacted you goes on the board.'), 'leads'),
			day(16, say('ما تلمسش الحملة', 'Do not touch the campaign'), say('لسه بتتعلم.', 'It is still learning.'), 'learn'),
			day(17, say('بص على الأرقام', 'Look at the numbers'), say('الصرف والعملاء والمبيعات والربح.', 'Spend, leads, sales and profit.'), 'results'),
			day(18, say('اكتب أسباب الرفض', 'Write down reasons for no'), say('من آخر 10 محادثات.', 'From the last 10 chats.'), 'leads'),
			day(19, say('حسّن الرد الأول', 'Improve the first reply'), say('على أكتر سبب رفض متكرر.', 'Answer the most common reason for no.'), 'content'),
			day(20, say('راجع التوصية', 'Review the recommendation'), say('وافق أو ارفض واكتب السبب.', 'Accept or decline and write why.'), 'results'),
			day(21, say('جهّز إعلان بديل', 'Prepare a backup ad'), say('غيّر أول جملة بس.', 'Change only the first line.'), 'content'),
			day(22, say('تابع اللي ما ردوش', 'Follow up with silent leads'), say('رسالة واحدة بس، وباحترام.', 'One message only, politely.'), 'leads'),
			day(23, say('انشر بوست من ورا الكواليس', 'Post a behind-the-scenes photo'), say('من غير بيع مباشر.', 'No direct selling.'), 'content'),
			day(24, say('قارن الإعلانين', 'Compare the two ads'), say('لو البيانات كفاية.', 'If there is enough data.'), 'results'),
			day(25, say('زوّد أو ثبّت', 'Raise or hold'), say('أقصى زيادة 20% في المرة.', 'At most 20% at a time.'), 'campaigns'),
			day(26, say('اسأل عميل عن رأيه', 'Ask a customer for feedback'), say('اطلب الإذن قبل ما تنشر أي كلام.', 'Ask permission before publishing any quote.'), 'leads'),
			day(27, say('اقرا درس إمتى توقف إعلان', 'Read the lesson on when to stop an ad'), say('دقيقتين.', 'Two minutes.'), 'learn'),
			day(28, say('جهّز محتوى جديد', 'Prepare new content'), say('فكرة جديدة من أسباب الرفض.', 'A new idea from the reasons for no.'), 'content'),
			day(29, say('اكتب اللي اتعلمته', 'Write what you learned'), say('3 سطور في سجل النتايج.', '3 lines in the results log.'), 'results'),
			day(30, say('خطة الشهر الجاي', 'Next month\'s plan'), say('عدّل الخطة على اللي اتعلمته.', 'Update the plan with what you learned.'), 'plan'),
		],
	};
}
