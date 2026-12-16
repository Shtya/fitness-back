import { mealPlanAsDto } from './nutrition.service';

/** A person edits one meal of their plan (the web's "edit meal"). */

const plan = {
	name: 'Cut',
	desc: null,
	notes: 'water',
	days: [
		{
			day: 'saturday',
			supplements: [{ name: 'D3', time: '09:00', timing: null, bestWith: null }],
			meals: [
				{
					title: 'Breakfast',
					time: '08:00',
					supplements: [],
					items: [
						{ id: 'item-1', name: 'Eggs', itemType: 'food', sourceId: 'food-egg', quantity: 2, unit: 'count', calories: 140, alternatives: [{ name: 'Tofu' }] },
						{ id: 'item-2', name: 'Milk', itemType: 'food', sourceId: 'food-milk', quantity: 200, unit: 'ml', calories: 120, alternatives: [] },
					],
				},
				{ title: 'Lunch', time: '14:00', supplements: [], items: [{ id: 'item-3', name: 'Rice', itemType: 'food', sourceId: 'food-rice', quantity: 150, unit: 'g', calories: 195 }] },
			],
		},
		{ day: 'sunday', supplements: [], meals: [] },
	],
};

describe('editing one meal', () => {
	const dto = mealPlanAsDto(plan, 'saturday', 0, [
		{ name: 'Eggs', quantity: 3, unit: 'count', calories: null },
		{ name: 'Milk', quantity: 200, unit: 'ml', calories: null },
		{ name: 'Banana', quantity: 1, unit: 'count', calories: 90 },
	]);
	const breakfast = dto.dayOverrides.saturday.meals[0];

	it('changes only that meal: the other meals, days and supplements stay as they were', () => {
		expect(dto.dayOverrides.saturday.meals[1].items).toEqual([expect.objectContaining({ name: 'Rice', sourceId: 'food-rice', quantity: 150, unit: 'g', calories: 195 })]);
		expect(dto.dayOverrides.saturday.supplements).toEqual([{ name: 'D3', time: '09:00', timing: null, bestWith: null }]);
		expect(dto.dayOverrides.sunday.meals).toEqual([]);
		expect(dto.notes).toBe('water');
		expect(dto.customizeDays).toBe(true);
	});

	it('kept foods keep their catalog link and alternatives; ml stays ml', () => {
		expect(breakfast.items[0]).toEqual(expect.objectContaining({ name: 'Eggs', sourceId: 'food-egg', quantity: 3, alternatives: [{ name: 'Tofu' }] }));
		expect(breakfast.items[1]).toEqual(expect.objectContaining({ name: 'Milk', sourceId: 'food-milk', unit: 'ml', calories: 120 }));
		expect(breakfast.items[2]).toEqual(expect.objectContaining({ name: 'Banana', sourceId: null, calories: 90 }));
	});

	it("a plan item's own id is never sent as a food id", () => {
		const ids = JSON.stringify(dto);
		expect(ids).not.toContain('item-1');
		expect(ids).not.toContain('item-3');
	});
});
