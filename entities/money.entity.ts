import {
	Entity,
	Column,
	Index,
	ManyToOne,
	OneToMany,
	JoinColumn,
	Unique,
} from 'typeorm';
import { CoreEntity } from './core.entity';
import { User } from './global.entity';

/* =========================================================
 * Enums
 * ======================================================= */

export enum MoneyCurrency {
	EGP = 'EGP',
	USD = 'USD',
	EUR = 'EUR',
}

export enum RecurrenceType {
	MONTHLY = 'monthly',
	WEEKLY = 'weekly',
	CUSTOM_MONTHS = 'custom_months',
}

export enum CommitmentType {
	FIXED = 'التزام',
	SUBSCRIPTION = 'اشتراك',
	JAMIA = 'جمعية',
}

export enum CommitmentStatus {
	PENDING = 'pending',
	PAID = 'paid',
	OVERDUE = 'overdue',
	CANCELLED = 'cancelled',
}

export enum FinanceNotificationType {
	WARN = 'warn',
	OK = 'ok',
	ALERT = 'alert',
}

export enum WalletAccountType {
	CASH = 'cash',
	E_WALLET = 'e_wallet',
	BANK = 'bank',
	CARD = 'card',
	OTHER = 'other',
}

export enum BalanceMode {
	MONTH = 'month',
	TODAY = 'today',
}

@Entity('wallet_accounts')
@Unique(['userId', 'name'])
export class WalletAccount extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@Index()
	@Column({ type: 'varchar', length: 120, default: 'Main Wallet' })
	name!: string;

	@Index()
	@Column({
		type: 'enum',
		enum: WalletAccountType,
		default: WalletAccountType.CASH,
	})
	type!: WalletAccountType;

	@Column({ type: 'enum', enum: MoneyCurrency, default: MoneyCurrency.EGP })
	currency!: MoneyCurrency;

	// Manual real balance entered by user: the total of bank + mobile wallet + cash.
	@Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
	openingBalance!: string;

	// Part of the total held in the bank / the mobile wallet. Cash is the rest
	// (openingBalance - bank - mobile wallet), so money moved by income and expenses lands in cash.
	@Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
	bankBalance!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2, default: 0 })
	mobileWalletBalance!: string;

	@Column({ type: 'boolean', default: true })
	isDefault!: boolean;

	@Column({ type: 'text', nullable: true })
	notes?: string | null;

	@OneToMany(() => IncomeEntry, (income) => income.account)
	incomes!: IncomeEntry[];

	@OneToMany(() => ExpenseEntry, (expense) => expense.account)
	expenses!: ExpenseEntry[];

	@OneToMany(() => FinancialCommitment, (commitment) => commitment.account)
	commitments!: FinancialCommitment[];

	@OneToMany(() => ZakatLog, (zakat) => zakat.account)
	zakatLogs!: ZakatLog[];
}

/* =========================================================
 * Income
 * ======================================================= */

@Entity('income_entries')
export class IncomeEntry extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@ManyToOne(() => WalletAccount, (account) => account.incomes, {
		nullable: true,
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'account_id' })
	account?: WalletAccount | null;

	@Index()
	@Column({ type: 'uuid', name: 'account_id', nullable: true })
	accountId?: string | null;

	@Index()
	@Column({ type: 'varchar', length: 180 })
	source!: string;

	@Column({ type: 'text', nullable: true })
	notes?: string | null;

	@Column({ type: 'decimal', precision: 12, scale: 2 })
	amount!: string;

	/** Wallet always moves EGP in `amount`. USD receipts keep `originalAmount` + locked `fxRate`. */
	@Column({ type: 'varchar', length: 3, default: 'EGP' })
	currency!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2, name: 'original_amount', nullable: true })
	originalAmount?: string | null;

	@Column({ type: 'decimal', precision: 12, scale: 6, name: 'fx_rate', nullable: true })
	fxRate?: string | null;

	@Index()
	@Column({ type: 'date' })
	date!: string;

	@Column({ type: 'boolean', default: false })
	recurring!: boolean;

	/** Which pocket the money lands in (wallet tab): cash on hand, mobile wallet or bank. */
	@Column({ type: 'varchar', length: 10, name: 'pocket', default: 'cash' })
	pocket!: 'cash' | 'wallet' | 'bank';

	@Column({
		type: 'enum',
		enum: RecurrenceType,
		default: RecurrenceType.MONTHLY,
		nullable: true,
	})
	recurrenceType?: RecurrenceType | null;

	@Column({ type: 'int', default: 1 })
	recurrenceEvery!: number;

	@Column({ type: 'boolean', default: true })
	isActive!: boolean;
}

/* =========================================================
 * Expenses
 * ======================================================= */

@Entity('expense_entries')
export class ExpenseEntry extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@ManyToOne(() => WalletAccount, (account) => account.expenses, {
		nullable: true,
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'account_id' })
	account?: WalletAccount | null;

	@Index()
	@Column({ type: 'uuid', name: 'account_id', nullable: true })
	accountId?: string | null;

	@Index()
	@Column({ type: 'varchar', length: 180 })
	description!: string;

	@Column({ type: 'varchar', length: 120, nullable: true })
	category?: string | null;

	@Column({ type: 'text', nullable: true })
	notes?: string | null;

	@Column({ type: 'decimal', precision: 12, scale: 2 })
	amount!: string;

	@Index()
	@Column({ type: 'date' })
	date!: string;

	@Column({ type: 'boolean', default: false })
	recurring!: boolean;

	@Column({
		type: 'enum',
		enum: RecurrenceType,
		default: RecurrenceType.MONTHLY,
		nullable: true,
	})
	recurrenceType?: RecurrenceType | null;

	@Column({ type: 'int', default: 1 })
	recurrenceEvery!: number;

	@Column({ type: 'boolean', default: true })
	isActive!: boolean;
}

/* =========================================================
 * Commitments
 * ======================================================= */

@Entity('financial_commitments')
export class FinancialCommitment extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@ManyToOne(() => WalletAccount, (account) => account.commitments, {
		nullable: true,
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'account_id' })
	account?: WalletAccount | null;

	@Index()
	@Column({ type: 'uuid', name: 'account_id', nullable: true })
	accountId?: string | null;

	@Index()
	@Column({ type: 'varchar', length: 180 })
	name!: string;

	@Index()
	@Column({ type: 'enum', enum: CommitmentType, default: CommitmentType.FIXED })
	type!: CommitmentType;

	@Column({ type: 'decimal', precision: 12, scale: 2 })
	amount!: string;

	@Index()
	@Column({ type: 'date' })
	dueDate!: string;

	@Index()
	@Column({
		type: 'enum',
		enum: CommitmentStatus,
		default: CommitmentStatus.PENDING,
	})
	status!: CommitmentStatus;

	@Column({ type: 'boolean', default: true })
	recurring!: boolean;

	@Column({
		type: 'enum',
		enum: RecurrenceType,
		default: RecurrenceType.MONTHLY,
		nullable: true,
	})
	recurrenceType?: RecurrenceType | null;

	@Column({ type: 'int', default: 1 })
	recurrenceEvery!: number;

	@Column({ type: 'varchar', length: 7, nullable: true })
	jamiaStart?: string | null;

	@Column({ type: 'varchar', length: 7, nullable: true })
	jamiaEnd?: string | null;

	@Column({ type: 'varchar', length: 7, nullable: true })
	jamiaMyMonth?: string | null;

	@Column({ type: 'text', nullable: true })
	notes?: string | null;
}

/* =========================================================
 * Zakat / Charity Log
 * ======================================================= */

@Entity('zakat_logs')
export class ZakatLog extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@ManyToOne(() => WalletAccount, (account) => account.zakatLogs, {
		nullable: true,
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'account_id' })
	account?: WalletAccount | null;

	@Index()
	@Column({ type: 'uuid', name: 'account_id', nullable: true })
	accountId?: string | null;

	@Column({ type: 'varchar', length: 180 })
	description!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2 })
	amount!: string;

	@Index()
	@Column({ type: 'date' })
	date!: string;

	@Column({ type: 'boolean', default: false })
	isZakat!: boolean;

	@Column({ type: 'text', nullable: true })
	notes?: string | null;
}

/* =========================================================
 * Finance Notifications
 * ======================================================= */

@Entity('finance_notifications')
export class FinanceNotification extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@Index()
	@Column({
		type: 'enum',
		enum: FinanceNotificationType,
		default: FinanceNotificationType.WARN,
	})
	type!: FinanceNotificationType;

	@Column({ type: 'varchar', length: 255 })
	text!: string;

	@Column({ type: 'varchar', length: 100, nullable: true })
	timeLabel?: string | null;

	@Column({ type: 'boolean', default: false })
	isRead!: boolean;

	@Column({ type: 'jsonb', nullable: true })
	meta?: Record<string, any> | null;
}

/* =========================================================
 * Expected Income / Money
 * ======================================================= */

@Entity('expected_entries')
export class ExpectedEntry extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@ManyToOne(() => WalletAccount, {
		nullable: true,
		onDelete: 'SET NULL',
	})
	@JoinColumn({ name: 'account_id' })
	account?: WalletAccount | null;

	@Index()
	@Column({ type: 'uuid', name: 'account_id', nullable: true })
	accountId?: string | null;

	@Index()
	@Column({ type: 'varchar', length: 180 })
	description!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2 })
	amount!: string;

	/** Nominal currency of `amount`. USD stays USD until the user marks it received. */
	@Column({ type: 'varchar', length: 3, default: 'EGP' })
	currency!: string;

	@Index()
	@Column({ type: 'date' })
	expectedDate!: string;

	/** Repeats every month for next-month cash forecast (salary, etc.). */
	@Column({ type: 'boolean', default: false })
	recurring!: boolean;

	/** Which pocket the money lands in (wallet tab): cash on hand, mobile wallet or bank. */
	@Column({ type: 'varchar', length: 10, name: 'pocket', default: 'cash' })
	pocket!: 'cash' | 'wallet' | 'bank';

	@Column({ type: 'text', nullable: true })
	notes?: string | null;
}

/* =========================================================
 * Gold holdings (valued daily at the market price)
 * Table: migrations/20261015_gold_holdings.sql
 * ======================================================= */

@Entity('gold_holdings')
export class GoldHolding extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	@Column({ type: 'varchar', length: 120, name: 'name' })
	name!: string;

	@Column({ type: 'decimal', precision: 10, scale: 3, name: 'grams' })
	grams!: string;

	@Column({ type: 'smallint', default: 21, name: 'karat' })
	karat!: number;

	@Column({ type: 'text', nullable: true, name: 'notes' })
	notes?: string | null;
}

/* =========================================================
 * Money lent to someone (still owed to the user)
 * Table: migrations/20261016_lent_loans.sql
 * ======================================================= */

@Entity('lent_loans')
export class LentLoan extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	/** Person who still has the money. */
	@Column({ type: 'varchar', length: 120, name: 'person' })
	person!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2, name: 'amount' })
	amount!: string;

	@Index()
	@Column({ type: 'date', name: 'lent_date' })
	lentDate!: string;

	/** When true, creating/updating this loan adjusts the available cash balance. */
	@Column({ type: 'boolean', name: 'affects_balance', default: false })
	affectsBalance!: boolean;

	@Column({ type: 'text', nullable: true, name: 'notes' })
	notes?: string | null;
}

/* =========================================================
 * Wallet tab spending log (what / how much / when)
 * Table: migrations/20261016_wallet_expenses.sql
 * ======================================================= */

@Entity('wallet_expenses')
export class WalletExpense extends CoreEntity {
	@ManyToOne(() => User, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'user_id' })
	user!: User;

	@Index()
	@Column({ type: 'uuid', name: 'user_id' })
	userId!: string;

	/** What the money was spent on. */
	@Column({ type: 'varchar', length: 180, name: 'name' })
	name!: string;

	@Column({ type: 'decimal', precision: 12, scale: 2, name: 'amount' })
	amount!: string;

	@Index()
	@Column({ type: 'date', name: 'spent_date' })
	spentDate!: string;

	/** When true (default), the spend is taken out of the available cash balance. */
	@Column({ type: 'boolean', name: 'affects_balance', default: true })
	affectsBalance!: boolean;

	/**
	 * True once this spend has been deducted from the wallet.
	 * Future-dated spends stay false until `spent_date` is due.
	 */
	@Column({ type: 'boolean', name: 'balance_applied', default: false })
	balanceApplied!: boolean;

	/** Where the money came from when deducted: cash on hand, mobile wallet or bank. */
	@Column({ type: 'varchar', length: 10, name: 'pocket', default: 'cash' })
	pocket!: 'cash' | 'wallet' | 'bank';

	/** Repeats every month for next-month cash forecast (rent, salary paid out, etc.). */
	@Column({ type: 'boolean', default: false })
	recurring!: boolean;

	@Column({ type: 'text', nullable: true, name: 'notes' })
	notes?: string | null;
}