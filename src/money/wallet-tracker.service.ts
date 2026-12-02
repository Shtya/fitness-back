import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import {
	ExpectedEntry,
	GoldHolding,
	IncomeEntry,
	LentLoan,
	RecurrenceType,
	WalletAccount,
	WalletExpense,
} from 'entities/money.entity';
import { isYmd, todayYmd } from '../billing/billing-rules';
import { goldValue } from './gold-price';
import { GoldPriceService } from './gold-price.service';
import { FxRateService } from './fx-rate.service';
import {
	CreateGoldHoldingDto,
	CreateLentLoanDto,
	CreateTrackerItemDto,
	CreateWalletExpenseDto,
	TrackerBalanceDto,
	UpdateGoldHoldingDto,
	UpdateLentLoanDto,
	UpdateTrackerItemDto,
	UpdateWalletExpenseDto,
} from './wallet-tracker.dto';
import {
	centsToDecimal,
	expenseIsDue,
	forecastRecurring,
	fromCents,
	monthRange,
	nextPocketCents,
	pocketsOf,
	normalizeTrackerCurrency,
	summarizeTracker,
	toCents,
	TrackerCurrency,
	TrackerItem,
	TrackerItemKind,
	usdToEgpCents,
} from './wallet-tracker.rules';

const LIST_LIMIT = 300;
const DEFAULT_WALLET_NAME = 'Main Wallet';

/** Production runs with synchronize off: add the pocket columns at boot (additive, default 0). */
const POCKET_SCHEMA_STATEMENTS = [
	`ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS "bankBalance" numeric(12,2) NOT NULL DEFAULT 0`,
	`ALTER TABLE wallet_accounts ADD COLUMN IF NOT EXISTS "mobileWalletBalance" numeric(12,2) NOT NULL DEFAULT 0`,
];
/** Same for the pocket an expense is paid from (skipped quietly until wallet_expenses exists). */
const EXPENSE_POCKET_STATEMENT = `ALTER TABLE wallet_expenses ADD COLUMN IF NOT EXISTS pocket varchar(10) NOT NULL DEFAULT 'cash'`;
/** And the pocket money comes into (received and expected money). */
const INCOME_POCKET_STATEMENTS = [
	`ALTER TABLE income_entries ADD COLUMN IF NOT EXISTS pocket varchar(10) NOT NULL DEFAULT 'cash'`,
	`ALTER TABLE expected_entries ADD COLUMN IF NOT EXISTS pocket varchar(10) NOT NULL DEFAULT 'cash'`,
];
type SpendPocket = 'cash' | 'wallet' | 'bank';
const spendPocket = (value: unknown): SpendPocket => (value === 'bank' || value === 'wallet' ? value : 'cash');
const UNDEFINED_TABLE = '42P01';

const isMissingTable = (error: any) => (error?.driverError?.code ?? error?.code) === UNDEFINED_TABLE;

/**
 * The WhatsApp "wallet" tab: one balance (the user's default wallet) plus money items.
 * Not received yet = ExpectedEntry, received = IncomeEntry, so the /money page sees the same data.
 * Every money move updates the item and the balance in one transaction (wallet row locked first).
 */
@Injectable()
export class WalletTrackerService {
	private readonly logger = new Logger(WalletTrackerService.name);

	constructor(
		@InjectDataSource() private readonly dataSource: DataSource,
		private readonly goldPrice: GoldPriceService,
		private readonly fxRate: FxRateService,
	) {}

	async onModuleInit() {
		try {
			for (const statement of POCKET_SCHEMA_STATEMENTS) await this.dataSource.query(statement);
		} catch (error) {
			this.logger.error(`Wallet pocket columns could not be added: ${(error as Error)?.message || error}`);
		}
		try {
			for (const statement of INCOME_POCKET_STATEMENTS) await this.dataSource.query(statement);
		} catch (error) {
			this.logger.error(`Income pocket columns could not be added: ${(error as Error)?.message || error}`);
		}
		try {
			await this.dataSource.query(EXPENSE_POCKET_STATEMENT);
		} catch (error) {
			if (!isMissingTable(error)) {
				this.logger.error(`Expense pocket column could not be added: ${(error as Error)?.message || error}`);
			}
		}
	}

	async getTracker(userId: string) {
		await this.applyDueExpenses(userId);
		const m = this.dataSource.manager;
		const [wallet, pending, received, gold, lent, expenses, fx] = await Promise.all([
			this.findWallet(m, userId, false),
			m.find(ExpectedEntry, {
				where: { userId },
				order: { expectedDate: 'ASC', created_at: 'ASC' },
				take: LIST_LIMIT,
			}),
			m.find(IncomeEntry, {
				where: { userId, isActive: true },
				order: { date: 'DESC', created_at: 'DESC' },
				take: LIST_LIMIT,
			}),
			this.getGold(userId),
			this.getLent(userId),
			this.getExpenses(userId),
			this.fxRate.getQuote(),
		]);
		const liveRate = fx?.usdToEgp ?? null;
		const items: TrackerItem[] = [
			...pending.map((row) => this.toPendingItem(row, liveRate)),
			...received.map((row) => this.toReceivedItem(row)),
		];
		const balanceCents = toCents(wallet?.openingBalance);
		const today = todayYmd();
		return {
			wallet: wallet ? { id: wallet.id, name: wallet.name, currency: wallet.currency } : null,
			pockets: (() => {
				const p = pocketsOf({
					totalCents: balanceCents,
					bankCents: toCents(wallet?.bankBalance),
					walletCents: toCents(wallet?.mobileWalletBalance),
				});
				return { bank: fromCents(p.bank), wallet: fromCents(p.wallet), cash: fromCents(p.cash) };
			})(),
			summary: summarizeTracker(balanceCents, items, today),
			forecast: forecastRecurring(balanceCents, items, expenses.items, today),
			fx: fx
				? { usdToEgp: fx.usdToEgp, updatedAt: fx.updatedAt, stale: fx.stale, source: fx.source }
				: null,
			items,
			gold,
			lent,
			expenses,
		};
	}

	async createGold(userId: string, dto: CreateGoldHoldingDto) {
		await this.withGoldTable(() =>
			this.dataSource.manager.save(
				this.dataSource.manager.create(GoldHolding, {
					userId,
					name: dto.name?.trim() || `Gold ${dto.karat}K`,
					grams: dto.grams.toFixed(3),
					karat: dto.karat,
				}),
			),
		);
		return this.getTracker(userId);
	}

	async updateGold(userId: string, id: string, dto: UpdateGoldHoldingDto) {
		await this.withGoldTable(async () => {
			const row = await this.findGold(userId, id);
			if (dto.name !== undefined) row.name = dto.name.trim() || row.name;
			if (dto.grams !== undefined) row.grams = dto.grams.toFixed(3);
			if (dto.karat !== undefined) row.karat = dto.karat;
			await this.dataSource.manager.save(row);
		});
		return this.getTracker(userId);
	}

	async deleteGold(userId: string, id: string) {
		await this.withGoldTable(async () => {
			await this.dataSource.manager.softRemove(await this.findGold(userId, id));
		});
		return this.getTracker(userId);
	}

	/** Holdings valued at today's price; `available: false` until the gold_holdings migration is applied. */
	private async getGold(userId: string) {
		const quotePromise = this.goldPrice.getQuote();
		let rows: GoldHolding[] = [];
		let available = true;
		try {
			rows = await this.dataSource.manager.find(GoldHolding, { where: { userId }, order: { created_at: 'ASC' } });
		} catch (error) {
			if (!isMissingTable(error)) throw error;
			available = false;
		}
		const quote = await quotePromise;
		const holdings = rows.map((row) => {
			const grams = Number(row.grams) || 0;
			return { id: row.id, name: row.name, grams, karat: row.karat, value: goldValue(grams, row.karat, quote?.perGram) };
		});
		const totalValue = quote ? fromCents(holdings.reduce((sum, h) => sum + toCents(h.value ?? 0), 0)) : null;
		const totalGrams = Math.round(holdings.reduce((sum, h) => sum + h.grams, 0) * 1000) / 1000;
		return { available, quote, holdings, totalGrams, totalValue };
	}

	private async findGold(userId: string, id: string) {
		const row = await this.dataSource.manager.findOne(GoldHolding, { where: { id, userId } });
		if (!row) throw new NotFoundException('Gold item not found');
		return row;
	}

	private async withGoldTable<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (isMissingTable(error)) {
				this.logger.warn('gold_holdings table is missing; apply migrations/20261015_gold_holdings.sql');
				throw new ServiceUnavailableException('Gold is not set up yet');
			}
			throw error;
		}
	}

	async createLent(userId: string, dto: CreateLentLoanDto) {
		const person = this.cleanName(dto.person);
		const date = this.cleanDate(dto.date) ?? todayYmd();
		const amount = centsToDecimal(toCents(dto.amount));
		const notes = dto.notes?.trim() || null;
		const affectsBalance = dto.affectsBalance !== false;
		await this.withLentTable(() =>
			this.dataSource.transaction(async (m) => {
				await m.save(
					m.create(LentLoan, {
						userId,
						person,
						amount,
						lentDate: date,
						affectsBalance,
						notes,
					}),
				);
				if (affectsBalance) {
					const wallet = await this.ensureWallet(m, userId);
					await this.moveBalance(m, wallet, -toCents(amount));
				}
			}),
		);
		return this.getTracker(userId);
	}

	async updateLent(userId: string, id: string, dto: UpdateLentLoanDto) {
		const date = this.cleanDate(dto.date);
		await this.withLentTable(() =>
			this.dataSource.transaction(async (m) => {
				const row = await this.lockLent(m, userId, id);
				// Legacy lent rows never touched the balance (column defaults to false).
				const beforeApplied = row.affectsBalance === true ? toCents(row.amount) : 0;
				if (dto.person !== undefined) row.person = this.cleanName(dto.person);
				if (dto.amount !== undefined) row.amount = centsToDecimal(toCents(dto.amount));
				if (date) row.lentDate = date;
				if (dto.affectsBalance !== undefined) row.affectsBalance = Boolean(dto.affectsBalance);
				if (dto.notes !== undefined) row.notes = dto.notes.trim() || null;
				await m.save(row);
				const afterApplied = row.affectsBalance === true ? toCents(row.amount) : 0;
				const correction = beforeApplied - afterApplied;
				if (correction) {
					const wallet = await this.ensureWallet(m, userId);
					await this.moveBalance(m, wallet, correction);
				}
			}),
		);
		return this.getTracker(userId);
	}

	async deleteLent(userId: string, id: string) {
		await this.withLentTable(() =>
			this.dataSource.transaction(async (m) => {
				const row = await this.lockLent(m, userId, id);
				await m.softRemove(row);
				if (row.affectsBalance === true) {
					const wallet = await this.ensureWallet(m, userId);
					await this.moveBalance(m, wallet, toCents(row.amount));
				}
			}),
		);
		return this.getTracker(userId);
	}

	async createExpense(userId: string, dto: CreateWalletExpenseDto) {
		const name = this.cleanName(dto.name);
		const date = this.cleanDate(dto.date) ?? todayYmd();
		const amount = centsToDecimal(toCents(dto.amount));
		const notes = dto.notes?.trim() || null;
		const affectsBalance = dto.affectsBalance !== false;
		const recurring = dto.recurring === true;
		const pocket = spendPocket(dto.pocket);
		const today = todayYmd();
		const applyNow = affectsBalance && expenseIsDue(date, today);
		await this.withExpenseTable(() =>
			this.dataSource.transaction(async (m) => {
				await m.save(
					m.create(WalletExpense, {
						userId,
						name,
						amount,
						spentDate: date,
						affectsBalance,
						balanceApplied: applyNow,
						recurring,
						pocket,
						notes,
					}),
				);
				if (applyNow) {
					const wallet = await this.ensureWallet(m, userId);
					await this.moveBalance(m, wallet, -toCents(amount), pocket);
				}
			}),
		);
		return this.getTracker(userId);
	}

	async updateExpense(userId: string, id: string, dto: UpdateWalletExpenseDto) {
		const date = this.cleanDate(dto.date);
		const today = todayYmd();
		await this.withExpenseTable(() =>
			this.dataSource.transaction(async (m) => {
				const row = await this.lockExpense(m, userId, id);
				const beforeApplied = row.balanceApplied === true ? toCents(row.amount) : 0;
				const beforePocket = spendPocket(row.pocket);
				if (dto.name !== undefined) row.name = this.cleanName(dto.name);
				if (dto.amount !== undefined) row.amount = centsToDecimal(toCents(dto.amount));
				if (date) row.spentDate = date;
				if (dto.affectsBalance !== undefined) row.affectsBalance = Boolean(dto.affectsBalance);
				if (dto.recurring !== undefined) row.recurring = Boolean(dto.recurring);
				if (dto.pocket !== undefined) row.pocket = spendPocket(dto.pocket);
				if (dto.notes !== undefined) row.notes = dto.notes.trim() || null;
				const shouldApply =
					row.affectsBalance !== false && expenseIsDue(String(row.spentDate).slice(0, 10), today);
				row.balanceApplied = shouldApply;
				await m.save(row);
				const afterApplied = shouldApply ? toCents(row.amount) : 0;
				const afterPocket = spendPocket(row.pocket);
				if (beforePocket === afterPocket) {
					const correction = beforeApplied - afterApplied;
					if (correction) {
						const wallet = await this.ensureWallet(m, userId);
						await this.moveBalance(m, wallet, correction, afterPocket);
					}
				} else if (beforeApplied || afterApplied) {
					const wallet = await this.ensureWallet(m, userId);
					if (beforeApplied) await this.moveBalance(m, wallet, beforeApplied, beforePocket);
					if (afterApplied) await this.moveBalance(m, wallet, -afterApplied, afterPocket);
				}
			}),
		);
		return this.getTracker(userId);
	}

	async deleteExpense(userId: string, id: string) {
		await this.withExpenseTable(() =>
			this.dataSource.transaction(async (m) => {
				const row = await this.lockExpense(m, userId, id);
				await m.softRemove(row);
				if (row.balanceApplied === true) {
					const wallet = await this.ensureWallet(m, userId);
					await this.moveBalance(m, wallet, toCents(row.amount), spendPocket(row.pocket));
				}
			}),
		);
		return this.getTracker(userId);
	}

	/** When a scheduled spend's date arrives, deduct it once and mark it applied. */
	private async applyDueExpenses(userId: string) {
		try {
			await this.dataSource.query(`SELECT 1 FROM wallet_expenses WHERE false`);
		} catch (error) {
			if (isMissingTable(error)) return;
			throw error;
		}
		const today = todayYmd();
		await this.dataSource.transaction(async (m) => {
			const due = await m
				.createQueryBuilder(WalletExpense, 'e')
				.setLock('pessimistic_write')
				.where('e.userId = :userId', { userId })
				.andWhere('e.affectsBalance = true')
				.andWhere('e.balanceApplied = false')
				.andWhere('e.spentDate <= :today', { today })
				.getMany();
			if (!due.length) return;
			const wallet = await this.ensureWallet(m, userId);
			const deltas: Record<SpendPocket, number> = { cash: 0, wallet: 0, bank: 0 };
			for (const row of due) {
				deltas[spendPocket(row.pocket)] -= toCents(row.amount);
				row.balanceApplied = true;
			}
			await m.save(due);
			for (const pocket of ['cash', 'wallet', 'bank'] as const) {
				if (deltas[pocket]) await this.moveBalance(m, wallet, deltas[pocket], pocket);
			}
		});
	}

	/** Money still with other people; `available: false` until the lent_loans migration is applied. */
	private async getLent(userId: string) {
		let rows: LentLoan[] = [];
		let available = true;
		try {
			rows = await this.dataSource.manager.find(LentLoan, {
				where: { userId },
				order: { lentDate: 'DESC', created_at: 'DESC' },
			});
		} catch (error) {
			if (!isMissingTable(error)) throw error;
			available = false;
		}
		const loans = rows.map((row) => ({
			id: row.id,
			person: row.person,
			amount: fromCents(toCents(row.amount)),
			date: String(row.lentDate).slice(0, 10),
			affectsBalance: row.affectsBalance === true,
			notes: row.notes ?? null,
		}));
		const total = fromCents(loans.reduce((sum, loan) => sum + toCents(loan.amount), 0));
		return { available, loans, total };
	}

	private async findLent(userId: string, id: string) {
		const row = await this.dataSource.manager.findOne(LentLoan, { where: { id, userId } });
		if (!row) throw new NotFoundException('Lent item not found');
		return row;
	}

	private async lockLent(m: EntityManager, userId: string, id: string) {
		const row = await m.findOne(LentLoan, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
		if (!row) throw new NotFoundException('Lent item not found');
		return row;
	}

	private async withLentTable<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (isMissingTable(error)) {
				this.logger.warn('lent_loans table is missing; apply migrations/20261016_lent_loans.sql');
				throw new ServiceUnavailableException('Lent money is not set up yet');
			}
			throw error;
		}
	}

	/** Spending log; `available: false` until the wallet_expenses migration is applied. */
	private async getExpenses(userId: string) {
		const today = todayYmd();
		const { start, end } = monthRange(today);
		const empty = {
			available: false as const,
			items: [] as Array<{
				id: string;
				name: string;
				amount: number;
				date: string;
				affectsBalance: boolean;
				balanceApplied: boolean;
				recurring: boolean;
				pocket: SpendPocket;
				notes: string | null;
			}>,
			total: 0,
			spentThisMonth: 0,
			month: start.slice(0, 7),
		};
		try {
			// Raw probe so a stale TypeORM metadata miss is not confused with "table missing".
			await this.dataSource.query(`SELECT 1 FROM wallet_expenses WHERE false`);
		} catch (error) {
			if (isMissingTable(error)) {
				this.logger.warn('wallet_expenses table is missing; apply migrations/20261016_wallet_expenses.sql');
				return empty;
			}
			this.logger.warn(`wallet_expenses probe failed: ${error instanceof Error ? error.message : error}`);
			throw error;
		}
		const rows = await this.dataSource.manager.find(WalletExpense, {
			where: { userId },
			order: { spentDate: 'DESC', created_at: 'DESC' },
			take: LIST_LIMIT,
		});
		const items = rows.map((row) => ({
			id: row.id,
			name: row.name,
			amount: fromCents(toCents(row.amount)),
			date: String(row.spentDate).slice(0, 10),
			affectsBalance: row.affectsBalance !== false,
			balanceApplied: row.balanceApplied === true,
			recurring: row.recurring === true,
			pocket: spendPocket(row.pocket),
			notes: row.notes ?? null,
		}));
		const total = fromCents(items.reduce((sum, row) => sum + toCents(row.amount), 0));
		const spentThisMonth = fromCents(
			items.reduce(
				(sum, row) =>
					row.balanceApplied && row.date >= start && row.date <= end ? sum + toCents(row.amount) : sum,
				0,
			),
		);
		return { available: true, items, total, spentThisMonth, month: start.slice(0, 7) };
	}

	private async lockExpense(m: EntityManager, userId: string, id: string) {
		const row = await m.findOne(WalletExpense, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
		if (!row) throw new NotFoundException('Expense not found');
		return row;
	}

	private async withExpenseTable<T>(run: () => Promise<T>): Promise<T> {
		try {
			await this.dataSource.query(`SELECT 1 FROM wallet_expenses WHERE false`);
			return await run();
		} catch (error) {
			if (isMissingTable(error)) {
				this.logger.warn('wallet_expenses table is missing; apply migrations/20261016_wallet_expenses.sql');
				throw new ServiceUnavailableException('Expenses are not set up yet');
			}
			throw error;
		}
	}

	async updateBalance(userId: string, dto: TrackerBalanceDto) {
		await this.dataSource.transaction(async (m) => {
			const wallet = await this.ensureWallet(m, userId);
			const next = nextPocketCents(
				{
					totalCents: toCents(wallet.openingBalance),
					bankCents: toCents(wallet.bankBalance),
					walletCents: toCents(wallet.mobileWalletBalance),
				},
				dto.mode,
				toCents(dto.amount),
				dto.pocket,
			);
			wallet.openingBalance = centsToDecimal(next.totalCents);
			wallet.bankBalance = centsToDecimal(next.bankCents);
			wallet.mobileWalletBalance = centsToDecimal(next.walletCents);
			await m.save(wallet);
		});
		return this.getTracker(userId);
	}

	async createItem(userId: string, dto: CreateTrackerItemDto) {
		const name = this.cleanName(dto.name);
		const date = this.cleanDate(dto.date) ?? todayYmd();
		const currency = normalizeTrackerCurrency(dto.currency);
		const amount = centsToDecimal(toCents(dto.amount));
		const notes = dto.notes?.trim() || null;
		const recurring = dto.recurring === true;
		const pocket = spendPocket(dto.pocket);
		await this.dataSource.transaction(async (m) => {
			if (!dto.received) {
				await m.save(
					m.create(ExpectedEntry, {
						userId,
						description: name,
						amount,
						currency,
						expectedDate: date,
						recurring,
						notes,
						pocket,
					}),
				);
				return;
			}
			const wallet = await this.ensureWallet(m, userId);
			const settled = await this.settleToEgp(currency, amount);
			await m.save(
				m.create(IncomeEntry, {
					userId,
					accountId: wallet.id,
					source: name,
					amount: settled.egpAmount,
					currency,
					originalAmount: settled.originalAmount,
					fxRate: settled.fxRate,
					date,
					notes,
					recurring,
					recurrenceType: recurring ? RecurrenceType.MONTHLY : null,
					isActive: true,
					pocket,
				}),
			);
			await this.moveBalance(m, wallet, toCents(settled.egpAmount), pocket);
		});
		return this.getTracker(userId);
	}

	async updateItem(userId: string, kind: TrackerItemKind, id: string, dto: UpdateTrackerItemDto) {
		const date = this.cleanDate(dto.date);
		const currency = dto.currency !== undefined ? normalizeTrackerCurrency(dto.currency) : undefined;
		await this.dataSource.transaction(async (m) => {
			if (kind === 'pending') {
				const row = await this.lockPending(m, userId, id);
				if (dto.name !== undefined) row.description = this.cleanName(dto.name);
				if (dto.amount !== undefined) row.amount = centsToDecimal(toCents(dto.amount));
				if (currency) row.currency = currency;
				if (date) row.expectedDate = date;
				if (dto.recurring !== undefined) row.recurring = Boolean(dto.recurring);
				if (dto.notes !== undefined) row.notes = dto.notes.trim() || null;
				if (dto.pocket !== undefined) row.pocket = spendPocket(dto.pocket);
				await m.save(row);
				return;
			}
			const wallet = await this.ensureWallet(m, userId);
			const row = await this.lockReceived(m, userId, id);
			const before = toCents(row.amount);
			const beforePocket = spendPocket(row.pocket);
			if (dto.pocket !== undefined) row.pocket = spendPocket(dto.pocket);
			if (dto.name !== undefined) row.source = this.cleanName(dto.name);
			if (date) row.date = date;
			if (dto.recurring !== undefined) {
				row.recurring = Boolean(dto.recurring);
				if (row.recurring) row.recurrenceType = RecurrenceType.MONTHLY;
			}
			if (dto.notes !== undefined) row.notes = dto.notes.trim() || null;
			if (dto.amount !== undefined || currency) {
				const nextCurrency = currency ?? normalizeTrackerCurrency(row.currency);
				const nextAmount = dto.amount !== undefined ? centsToDecimal(toCents(dto.amount)) : row.originalAmount || row.amount;
				if (nextCurrency === 'USD') {
					const rate = row.fxRate ? Number(row.fxRate) : await this.fxRate.requireUsdToEgp();
					row.currency = 'USD';
					row.originalAmount = nextAmount;
					row.fxRate = String(rate);
					row.amount = centsToDecimal(usdToEgpCents(Number(nextAmount), rate));
				} else {
					row.currency = 'EGP';
					row.originalAmount = null;
					row.fxRate = null;
					row.amount = nextAmount;
				}
			}
			await m.save(row);
			const afterPocket = spendPocket(row.pocket);
			if (afterPocket === beforePocket) await this.moveBalance(m, wallet, toCents(row.amount) - before, afterPocket);
			else {
				// moved to another pocket: out of the old one, into the new one
				await this.moveBalance(m, wallet, -before, beforePocket);
				await this.moveBalance(m, wallet, toCents(row.amount), afterPocket);
			}
		});
		return this.getTracker(userId);
	}

	/** Received ⇄ not received. Receiving locks USD at today's FX and adds EGP to the balance. */
	async toggleItem(userId: string, kind: TrackerItemKind, id: string) {
		await this.dataSource.transaction(async (m) => {
			const wallet = await this.ensureWallet(m, userId);
			if (kind === 'pending') {
				const row = await this.lockPending(m, userId, id);
				const currency = normalizeTrackerCurrency(row.currency);
				const settled = await this.settleToEgp(currency, row.amount);
				const recurring = row.recurring === true;
				await m.save(
					m.create(IncomeEntry, {
						userId,
						accountId: wallet.id,
						source: row.description,
						amount: settled.egpAmount,
						currency,
						originalAmount: settled.originalAmount,
						fxRate: settled.fxRate,
						date: todayYmd(),
						notes: row.notes ?? null,
						recurring,
						recurrenceType: recurring ? RecurrenceType.MONTHLY : null,
						isActive: true,
						pocket: spendPocket(row.pocket),
					}),
				);
				await m.softRemove(row);
				await this.moveBalance(m, wallet, toCents(settled.egpAmount), spendPocket(row.pocket));
				return;
			}
			const row = await this.lockReceived(m, userId, id);
			const currency = normalizeTrackerCurrency(row.currency);
			const pendingAmount = currency === 'USD' && row.originalAmount ? row.originalAmount : row.amount;
			await m.save(
				m.create(ExpectedEntry, {
					userId,
					description: row.source,
					amount: pendingAmount,
					currency,
					expectedDate: row.date,
					recurring: row.recurring === true,
					notes: row.notes ?? null,
					pocket: spendPocket(row.pocket),
				}),
			);
			await m.softRemove(row);
			await this.moveBalance(m, wallet, -toCents(row.amount), spendPocket(row.pocket));
		});
		return this.getTracker(userId);
	}

	/** `revertBalance` only matters for received items: take their amount back out of the balance. */
	async deleteItem(userId: string, kind: TrackerItemKind, id: string, revertBalance: boolean) {
		await this.dataSource.transaction(async (m) => {
			if (kind === 'pending') {
				await m.softRemove(await this.lockPending(m, userId, id));
				return;
			}
			const wallet = revertBalance ? await this.ensureWallet(m, userId) : null;
			const row = await this.lockReceived(m, userId, id);
			await m.softRemove(row);
			if (wallet) await this.moveBalance(m, wallet, -toCents(row.amount), spendPocket(row.pocket));
		});
		return this.getTracker(userId);
	}

	private toPendingItem(row: ExpectedEntry, liveRate: number | null): TrackerItem {
		const currency = normalizeTrackerCurrency(row.currency);
		const amount = fromCents(toCents(row.amount));
		const fxRate = currency === 'USD' ? liveRate : null;
		const egpAmount = currency === 'USD' && liveRate ? fromCents(usdToEgpCents(amount, liveRate)) : amount;
		return {
			id: row.id,
			kind: 'pending',
			name: row.description,
			amount,
			egpAmount,
			currency,
			fxRate,
			date: String(row.expectedDate).slice(0, 10),
			notes: row.notes ?? null,
			recurring: row.recurring === true,
			pocket: spendPocket(row.pocket),
		};
	}

	private toReceivedItem(row: IncomeEntry): TrackerItem {
		const currency = normalizeTrackerCurrency(row.currency);
		const egpAmount = fromCents(toCents(row.amount));
		const fxRate = row.fxRate != null ? Number(row.fxRate) : null;
		const amount =
			currency === 'USD' && row.originalAmount != null ? fromCents(toCents(row.originalAmount)) : egpAmount;
		return {
			id: row.id,
			kind: 'received',
			name: row.source,
			amount,
			egpAmount,
			currency,
			fxRate: Number.isFinite(fxRate as number) ? fxRate : null,
			date: String(row.date).slice(0, 10),
			notes: row.notes ?? null,
			recurring: row.recurring === true,
			pocket: spendPocket(row.pocket),
		};
	}

	/** Convert a nominal amount into the EGP that joins the wallet (locks today's FX for USD). */
	private async settleToEgp(currency: TrackerCurrency, amount: string) {
		if (currency !== 'USD') {
			return { egpAmount: centsToDecimal(toCents(amount)), originalAmount: null as string | null, fxRate: null as string | null };
		}
		let rate: number;
		try {
			rate = await this.fxRate.requireUsdToEgp();
		} catch {
			throw new BadRequestException('USD exchange rate is unavailable right now');
		}
		return {
			egpAmount: centsToDecimal(usdToEgpCents(Number(amount), rate)),
			originalAmount: centsToDecimal(toCents(amount)),
			fxRate: String(rate),
		};
	}

	private cleanName(value: string): string {
		const name = String(value ?? '').trim();
		if (!name) throw new BadRequestException('Name is required');
		return name;
	}

	private cleanDate(value?: string): string | undefined {
		if (value === undefined) return undefined;
		if (!isYmd(value)) throw new BadRequestException('Invalid date');
		return value;
	}

	/**
	 * Move the total balance. With a pocket, that pocket moves too: bank and mobile wallet are
	 * stored amounts, cash is whatever is left of the total, so "cash" only moves the total.
	 */
	private async moveBalance(m: EntityManager, wallet: WalletAccount, deltaCents: number, pocket: SpendPocket = 'cash') {
		if (!deltaCents) return;
		wallet.openingBalance = centsToDecimal(toCents(wallet.openingBalance) + deltaCents);
		if (pocket === 'bank') wallet.bankBalance = centsToDecimal(toCents(wallet.bankBalance) + deltaCents);
		if (pocket === 'wallet') {
			wallet.mobileWalletBalance = centsToDecimal(toCents(wallet.mobileWalletBalance) + deltaCents);
		}
		await m.save(wallet);
	}

	private async lockPending(m: EntityManager, userId: string, id: string) {
		const row = await m.findOne(ExpectedEntry, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
		if (!row) throw new NotFoundException('Item not found');
		return row;
	}

	private async lockReceived(m: EntityManager, userId: string, id: string) {
		const row = await m.findOne(IncomeEntry, { where: { id, userId }, lock: { mode: 'pessimistic_write' } });
		if (!row) throw new NotFoundException('Item not found');
		return row;
	}

	private async findWallet(m: EntityManager, userId: string, lock: boolean) {
		const options = lock ? { lock: { mode: 'pessimistic_write' as const } } : {};
		return (
			(await m.findOne(WalletAccount, { where: { userId, isDefault: true }, order: { created_at: 'ASC' }, ...options })) ??
			(await m.findOne(WalletAccount, { where: { userId }, order: { created_at: 'ASC' }, ...options }))
		);
	}

	/** Locked default wallet; created on first use. Names stay unique per user, including soft-deleted ones. */
	private async ensureWallet(m: EntityManager, userId: string): Promise<WalletAccount> {
		const existing = await this.findWallet(m, userId, true);
		if (existing) return existing;
		const taken = new Set(
			(await m.find(WalletAccount, { where: { userId }, withDeleted: true, select: { id: true, name: true } })).map(
				(w) => w.name,
			),
		);
		let name = DEFAULT_WALLET_NAME;
		for (let i = 2; taken.has(name); i++) name = `${DEFAULT_WALLET_NAME} ${i}`;
		return m.save(m.create(WalletAccount, { userId, name, openingBalance: '0.00', isDefault: true }));
	}
}
