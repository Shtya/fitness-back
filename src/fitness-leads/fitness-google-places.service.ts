import { Injectable } from '@nestjs/common';
import axios from 'axios';

const FIELD_MASK =
	'places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.addressComponents,places.websiteUri,places.internationalPhoneNumber,places.nationalPhoneNumber,places.googleMapsUri,nextPageToken';

export class GooglePlacesError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

@Injectable()
export class FitnessGooglePlacesService {
	/** One page (up to 20 places) and the token of the next one. Throws, so the caller can tell "none" from "refused". */
	async textSearchPage(apiKey: string, query: string, countryCode: string, pageToken?: string | null) {
		try {
			const { data } = await axios.post(
				'https://places.googleapis.com/v1/places:searchText',
				{ textQuery: query, regionCode: countryCode, pageSize: 20, ...(pageToken ? { pageToken } : {}) },
				{
					headers: {
						'Content-Type': 'application/json',
						'X-Goog-Api-Key': apiKey,
						'X-Goog-FieldMask': FIELD_MASK,
					},
					timeout: 25000,
				},
			);
			return {
				places: (data.places || []).map((p: any) => ({ ...p, _source: 'google_text' })) as any[],
				next: (data.nextPageToken as string) || null,
			};
		} catch (error: any) {
			throw new GooglePlacesError(
				Number(error?.response?.status) || 0,
				error?.response?.data?.error?.message || error?.message || 'request failed',
			);
		}
	}
}
