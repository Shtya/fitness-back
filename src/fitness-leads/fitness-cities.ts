/**
 * Every city worth searching, per country, biggest first: "all cities" walks the whole list.
 * AREAS are districts of the biggest cities. Google returns at most 60 places per question, so a
 * large search asks again district by district once the cities themselves are done.
 */
export const COUNTRY_CITIES = {
	eg: [
		'Cairo', 'Giza', 'Alexandria', '6th of October', 'New Cairo', 'Sheikh Zayed City', 'Shubra El Kheima', 'Helwan',
		'Mansoura', 'Tanta', 'Zagazig', 'Ismailia', 'Suez', 'Port Said', 'Damietta', 'New Damietta', 'Damanhour',
		'Kafr El Sheikh', 'Banha', 'Shibin El Kom', 'El Mahalla El Kubra', '10th of Ramadan City', 'Obour City',
		'El Shorouk', 'Badr City', 'Madinaty', 'Sadat City', 'Fayoum', 'Beni Suef', 'Minya', 'Assiut', 'Sohag', 'Qena',
		'Luxor', 'Aswan', 'Hurghada', 'Sharm El Sheikh', 'Dahab', 'Marsa Matrouh', 'Arish', 'Kharga', 'Mit Ghamr',
		'Desouk', 'Kafr El Dawwar', 'Belbeis', 'Mallawi',
	],
	sa: [
		'Riyadh', 'Jeddah', 'Dammam', 'Mecca', 'Medina', 'Khobar', 'Dhahran', 'Taif', 'Tabuk', 'Buraidah', 'Unaizah',
		'Khamis Mushait', 'Abha', 'Hail', 'Hofuf', 'Al Mubarraz', 'Jubail', 'Qatif', 'Yanbu', 'Najran', 'Jazan', 'Al Kharj',
		'Hafar Al-Batin', 'Sakaka', 'Arar', 'Al Bahah', 'Bisha', 'Al Majmaah', 'Rabigh', 'Ras Tanura',
	],
	ae: [
		'Dubai', 'Abu Dhabi', 'Sharjah', 'Ajman', 'Al Ain', 'Ras Al Khaimah', 'Fujairah', 'Umm Al Quwain', 'Khor Fakkan',
		'Kalba', 'Madinat Zayed', 'Ruwais',
	],
	qa: ['Doha', 'Al Rayyan', 'Al Wakrah', 'Lusail', 'Al Khor', 'Umm Salal', 'Mesaieed', 'Dukhan'],
	kw: [
		'Kuwait City', 'Hawalli', 'Salmiya', 'Farwaniya', 'Jabriya', 'Mangaf', 'Fahaheel', 'Mahboula', 'Jahra',
		'Sabah Al Salem', 'Khaitan', 'Mubarak Al-Kabeer', 'Ahmadi',
	],
	bh: ['Manama', 'Riffa', 'Muharraq', 'Hamad Town', 'Isa Town', 'Sitra', 'Budaiya', 'Juffair', 'Saar'],
	om: ['Muscat', 'Salalah', 'Sohar', 'Seeb', 'Nizwa', 'Sur', 'Barka', 'Rustaq', 'Ibri', 'Saham', 'Buraimi', 'Khasab', 'Duqm'],
};

export const CITY_AREAS: Record<string, string[]> = {
	Cairo: [
		'Nasr City', 'Heliopolis', 'Maadi', 'Zamalek', 'Downtown Cairo', 'Mokattam', 'Shubra', 'Ain Shams', 'El Marg',
		'El Matareya', 'Hadayek El Kobba', 'El Rehab', 'Garden City', 'El Zeitoun',
	],
	Giza: ['Mohandessin', 'Dokki', 'Agouza', 'Haram', 'Faisal', 'Imbaba', 'Hadayek El Ahram', 'Warraq'],
	Alexandria: ['Smouha', 'Sidi Gaber', 'Miami', 'Montaza', 'Sidi Bishr', 'Stanley', 'Agami', 'Borg El Arab', 'Louran'],
	'New Cairo': ['Fifth Settlement', 'First Settlement', 'Third Settlement'],
	Riyadh: ['Al Olaya', 'Al Malqa', 'Al Yasmin', 'An Nakheel', 'Al Naseem', 'As Suwaidi', 'Al Aqiq', 'Al Rawdah', 'Hittin', 'Qurtubah'],
	Jeddah: ['Al Hamra', 'Al Rawdah', 'Ash Shati', 'As Salamah', 'Al Safa', 'Al Naeem', 'Obhur', 'Al Marwah'],
	Dubai: [
		'Dubai Marina', 'Jumeirah', 'Business Bay', 'Downtown Dubai', 'Al Barsha', 'Deira', 'Bur Dubai', 'Al Quoz', 'JLT',
		'Dubai Silicon Oasis', 'Mirdif', 'JVC', 'Al Nahda',
	],
	'Abu Dhabi': ['Khalifa City', 'Al Reem Island', 'Mussafah', 'Yas Island', 'Al Khalidiyah', 'Mohammed Bin Zayed City'],
	Sharjah: ['Al Majaz', 'Al Nahda', 'Al Khan', 'Muwaileh'],
	Doha: ['West Bay', 'The Pearl', 'Al Sadd', 'Old Airport', 'Al Waab'],
	Muscat: ['Al Khuwair', 'Qurum', 'Ruwi', 'Al Ghubrah', 'Bawshar', 'Al Mawaleh'],
};
