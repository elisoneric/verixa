import { Injectable, BadRequestException, InternalServerErrorException, NotFoundException, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { Wallet } from './entities/wallet.entity';
import { Transaction, TransactionStatus } from './entities/transaction.entity';
import { Environment, EnvironmentConfig } from '../organizations/entities/environment-config.entity';
import { User, UserRole } from '../users/entities/user.entity';
import { Organization, OrganizationTier } from '../organizations/entities/organization.entity';
import { VerificationLog, VerificationStatus } from '../verifications/entities/verification-log.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { SystemConfig } from '../admin/entities/system-config.entity';
import { PaystackService } from './paystack.service';
import * as crypto from 'crypto';
import axios from 'axios';

@Injectable()
export class BillingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingService.name);
  private autoDvaSyncTimer: NodeJS.Timeout | null = null;
  private isAutoDvaSyncRunning = false;

  constructor(
    private dataSource: DataSource,
    @InjectRepository(Wallet)
    private walletRepository: Repository<Wallet>,
    @InjectRepository(Transaction)
    private transactionRepository: Repository<Transaction>,
    @InjectRepository(Organization)
    private orgRepository: Repository<Organization>,
    @InjectRepository(SystemConfig)
    private configRepository: Repository<SystemConfig>,
    @InjectRepository(EnvironmentConfig)
    private envConfigRepository: Repository<EnvironmentConfig>,
    @InjectRepository(User)
    private userRepository: Repository<User>,
    @InjectRepository(VerificationLog)
    private verifyLogRepository: Repository<VerificationLog>,
    private notificationsService: NotificationsService,
    private paystackService: PaystackService,
  ) {}

  onModuleInit() {
    // Automatically reconcile incoming DVA transfers every 25s as a safety net alongside Paystack webhooks
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) return;
    this.autoDvaSyncTimer = setInterval(() => {
      this.autoReconcileDvaDeposits().catch(() => {});
    }, 25_000);
    if (typeof this.autoDvaSyncTimer.unref === 'function') {
      this.autoDvaSyncTimer.unref();
    }
    // Run an initial check 5s after startup
    const initTimer = setTimeout(() => {
      this.autoReconcileDvaDeposits().catch(() => {});
    }, 5_000);
    if (typeof initTimer.unref === 'function') {
      initTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.autoDvaSyncTimer) {
      clearInterval(this.autoDvaSyncTimer);
      this.autoDvaSyncTimer = null;
    }
  }

  async autoReconcileDvaDeposits(): Promise<void> {
    if (this.isAutoDvaSyncRunning) return;
    this.isAutoDvaSyncRunning = true;
    try {
      const recentTxs = await this.paystackService.fetchRecentTransactions(25);
      if (!recentTxs.length) return;

      const orgs = await this.orgRepository.find({ relations: { users: true } });
      for (const tx of recentTxs) {
        if (tx.status !== 'success' || !tx.reference) continue;

        const isDvaTx =
          tx.channel === 'dedicated_nuban' ||
          Boolean(tx.dvaAccountNumber) ||
          Boolean(tx.customerEmail && tx.customerEmail.toLowerCase().startsWith('org-'));
        if (!isDvaTx) continue;

        const existing = await this.transactionRepository.findOne({ where: { referenceId: tx.reference } });
        if (existing) continue;

        const matchedOrg = orgs.find((o) => {
          const dva = (o.complianceData as any)?.dva;
          if (tx.dvaAccountNumber && dva?.accountNumber === tx.dvaAccountNumber) return true;
          if (tx.customerCode && dva?.customerCode === tx.customerCode) return true;
          const prefixEmail = `org-${o.id.slice(0, 8)}@verixaid.com`.toLowerCase();
          if (tx.customerEmail && tx.customerEmail.toLowerCase() === prefixEmail) return true;
          if (tx.customerEmail && o.users?.some((u) => u.email?.toLowerCase() === tx.customerEmail?.toLowerCase())) return true;
          return false;
        });

        if (!matchedOrg) continue;

        const notifyEmail = matchedOrg.users?.[0]?.email || tx.customerEmail || '';
        await this.handleSuccessfulTopup(
          notifyEmail,
          tx.amount,
          tx.reference,
          matchedOrg.id,
          {
            dvaAccountNumber: tx.dvaAccountNumber || (matchedOrg.complianceData as any)?.dva?.accountNumber,
            customerCode: tx.customerCode || (matchedOrg.complianceData as any)?.dva?.customerCode,
            channel: tx.channel || 'dedicated_nuban',
            description: 'Dedicated Bank Transfer (DVA)',
          },
        );
        this.logger.log(`Auto-confirmed DVA deposit ${tx.reference} (₦${tx.amount}) for org ${matchedOrg.id}`);
      }
    } catch (err: any) {
      this.logger.warn(`Auto DVA reconcile cycle skipped: ${err?.message}`);
    } finally {
      this.isAutoDvaSyncRunning = false;
    }
  }

  private cachedConfigs: Record<string, string> | null = null;
  private configCacheExpiresAt = 0;

  invalidateConfigCache() {
    this.cachedConfigs = null;
    this.configCacheExpiresAt = 0;
  }

  private async getConfigMap(): Promise<Record<string, string>> {
    const now = Date.now();
    if (this.cachedConfigs && now < this.configCacheExpiresAt) {
      return this.cachedConfigs;
    }
    const configs = await this.configRepository.find();
    const configMap: Record<string, string> = {};
    configs.forEach((c) => (configMap[c.key] = c.value));
    this.cachedConfigs = configMap;
    this.configCacheExpiresAt = now + 60000; // 60s in-memory cache
    return configMap;
  }

  async getEffectiveRate(
    orgId: string,
    serviceType: 'bvn' | 'nin' | 'nuban' | 'nin_advance' | 'nin_slip' | 'nin_card' | 'nin_premium' | 'nin_premium_ui' | 'nin_premium_details' | 'phone' | 'cac' | 'nuban_kyc' | 'sms' | 'airtime' | 'data',
    isCacheHit = false
  ): Promise<{
    effectiveRate: number;
    baseRate: number;
    discountPercent: number;
    tier: string;
    isCustom: boolean;
    isCacheHit: boolean;
  }> {
    const org = await this.orgRepository.findOne({ where: { id: orgId } });
    const configMap = await this.getConfigMap();

    // 1. Base default prices (Live vs Smart Cache)
    let defaultLive = 125;
    let defaultCache = 50;

    if (serviceType === 'nuban') {
      return {
        effectiveRate: 0,
        baseRate: 0,
        discountPercent: 100,
        tier: org?.tier || OrganizationTier.STARTER,
        isCustom: false,
        isCacheHit,
      };
    } else if (serviceType === 'bvn') {
      defaultLive = 95;
      defaultCache = 38;
    } else if (serviceType === 'nin' || serviceType === 'nin_advance') {
      defaultLive = 120;
      defaultCache = 50;
    } else if (serviceType === 'nin_premium') {
      defaultLive = 120;
      defaultCache = 0;
    } else if (serviceType === 'nin_premium_details') {
      defaultLive = 300;
      defaultCache = 120;
    } else if (serviceType === 'nin_premium_ui') {
      defaultLive = 350;
      defaultCache = 50;
    } else if (serviceType === 'nin_card') {
      defaultLive = 300;
      defaultCache = 50;
    } else if (serviceType === 'nin_slip') {
      defaultLive = 250;
      defaultCache = 50;
    } else if (serviceType === 'phone') {
      defaultLive = 50;
      defaultCache = 20;
    } else if (serviceType === 'cac') {
      defaultLive = 120;
      defaultCache = 48;
    } else if (serviceType === 'nuban_kyc') {
      defaultLive = 35;
      defaultCache = 14;
    } else if (serviceType === 'sms') {
      defaultLive = 5;
      defaultCache = 5;
    } else if (serviceType === 'airtime' || serviceType === 'data') {
      defaultLive = 0;
      defaultCache = 0;
    }

    let baseRate = isCacheHit ? defaultCache : defaultLive;
    
    if (isCacheHit) {
      if (serviceType === 'bvn' && configMap['BASE_BVN_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_BVN_CACHE_PRICE'], 10);
      else if ((serviceType === 'nin' || serviceType === 'nin_advance') && configMap['BASE_NIN_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_CACHE_PRICE'], 10);
      else if (serviceType === 'nin_premium' && configMap['BASE_NIN_PREMIUM_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_CACHE_PRICE'], 10);
      else if (serviceType === 'nin_premium_details' && configMap['BASE_NIN_PREMIUM_DETAILS_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_DETAILS_CACHE_PRICE'], 10);
      else if (serviceType === 'nin_premium_ui' && configMap['BASE_NIN_PREMIUM_UI_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_UI_CACHE_PRICE'], 10);
      else if (serviceType === 'nin_card' && configMap['BASE_NIN_CARD_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_CARD_CACHE_PRICE'], 10);
      else if (serviceType === 'nin_slip' && configMap['BASE_NIN_SLIP_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_SLIP_CACHE_PRICE'], 10);
      else if (serviceType === 'phone' && configMap['BASE_PHONE_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_PHONE_CACHE_PRICE'], 10);
      else if (serviceType === 'cac' && configMap['BASE_CAC_CACHE_PRICE']) baseRate = parseInt(configMap['BASE_CAC_CACHE_PRICE'], 10);
    } else {
      if (serviceType === 'bvn' && configMap['BASE_BVN_PRICE']) baseRate = parseInt(configMap['BASE_BVN_PRICE'], 10);
      else if (serviceType === 'nin' && configMap['BASE_NIN_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PRICE'], 10);
      else if (serviceType === 'nin_advance' && configMap['BASE_NIN_ADVANCE_PRICE']) baseRate = parseInt(configMap['BASE_NIN_ADVANCE_PRICE'], 10);
      else if (serviceType === 'nin_premium' && configMap['BASE_NIN_PREMIUM_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_PRICE'], 10);
      else if (serviceType === 'nin_premium_details' && configMap['BASE_NIN_PREMIUM_DETAILS_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_DETAILS_PRICE'], 10);
      else if (serviceType === 'nin_premium_ui' && configMap['BASE_NIN_PREMIUM_UI_PRICE']) baseRate = parseInt(configMap['BASE_NIN_PREMIUM_UI_PRICE'], 10);
      else if (serviceType === 'nin_card' && configMap['BASE_NIN_CARD_PRICE']) baseRate = parseInt(configMap['BASE_NIN_CARD_PRICE'], 10);
      else if (serviceType === 'nin_slip' && configMap['BASE_NIN_SLIP_PRICE']) baseRate = parseInt(configMap['BASE_NIN_SLIP_PRICE'], 10);
      else if (serviceType === 'phone' && configMap['BASE_PHONE_PRICE']) baseRate = parseInt(configMap['BASE_PHONE_PRICE'], 10);
      else if (serviceType === 'cac' && configMap['BASE_CAC_PRICE']) baseRate = parseInt(configMap['BASE_CAC_PRICE'], 10);
      else if (serviceType === 'data' && configMap['BASE_DATA_PRICE']) baseRate = parseInt(configMap['BASE_DATA_PRICE'], 10);
      else if (serviceType === 'sms' && configMap['BASE_SMS_PRICE']) baseRate = parseInt(configMap['BASE_SMS_PRICE'], 10);
      else if (serviceType === 'airtime' && configMap['BASE_AIRTIME_PRICE']) baseRate = parseInt(configMap['BASE_AIRTIME_PRICE'], 10);
    }

    let price = baseRate;
    let isCustom = false;

    // 2. Custom org rate if explicitly set (takes precedence)
    if (!isCacheHit) {
      if (serviceType === 'bvn' && org?.customBvnRate != null && org.customBvnRate > 0) {
        price = org.customBvnRate;
        isCustom = true;
      } else if (serviceType === 'nin' && org?.customNinRate != null && org.customNinRate > 0) {
        price = org.customNinRate;
        isCustom = true;
      }
    }

    // 4. Bonus Day / Promotional Slash
    const bonusActive = configMap['BONUS_DISCOUNT_ACTIVE'] === 'true';
    const bonusPercent = parseInt(configMap['BONUS_DISCOUNT_PERCENT'] || '0', 10);

    if (bonusActive && bonusPercent > 0) {
      price = Math.max(1, Math.round(price * (1 - bonusPercent / 100)));
    }

    const discountPercent = Math.round(((baseRate - price) / baseRate) * 100);

    return {
      effectiveRate: price,
      baseRate,
      discountPercent: Math.max(0, discountPercent),
      tier: org?.tier || 'STARTER',
      isCustom,
      isCacheHit,
    };
  }

  async isSuperAdminOrg(orgId: string): Promise<boolean> {
    const adminEmails = (process.env.ADMIN_EMAILS || 'admin@verixaid.com,elisoneric@gmail.com')
      .split(',')
      .map((e) => e.trim().toLowerCase());
    
    const users = await this.userRepository.find({ where: { org_id: orgId } });
    const hasAdminUser = users.some(u => 
      u.role === UserRole.SUPER_ADMIN || adminEmails.includes((u.email || '').toLowerCase())
    );
    if (hasAdminUser) return true;

    const org = await this.orgRepository.findOne({ where: { id: orgId } });
    if (org) {
      if (
        org.name?.toLowerCase().includes('verixa admin') || 
        (org.complianceData as any)?.isAdminOrg === true
      ) {
        return true;
      }
    }
    return false;
  }

  async getBalance(orgId: string) {
    const org = await this.orgRepository.findOne({ where: { id: orgId } });
    const wallets = await this.walletRepository.find({ where: { org_id: orgId } });
    const liveWallet = wallets.find((w) => w.environment === Environment.LIVE);
    const sandboxWallet = wallets.find((w) => w.environment === Environment.SANDBOX);
    const isAdmin = await this.isSuperAdminOrg(orgId);

    // If admin org, calculate direct upstream usage at Dojah rates
    let adminUsageCost = 0;
    let adminCallsCount = 0;
    if (isAdmin) {
      const configMap = await this.getConfigMap();
      const dojahCosts: Record<string, number> = {
        nin: parseInt(configMap['DOJAH_COST_NIN'] || '60', 10),
        nin_advance: parseInt(configMap['DOJAH_COST_NIN_ADVANCE'] || '85', 10),
        nin_premium: parseInt(configMap['DOJAH_COST_NIN_PREMIUM'] || '60', 10),
        nin_premium_details: parseInt(configMap['DOJAH_COST_NIN_PREMIUM_DETAILS'] || '150', 10),
        nin_premium_ui: parseInt(configMap['DOJAH_COST_NIN_PREMIUM'] || '60', 10),
        nin_card: parseInt(configMap['DOJAH_COST_NIN_SLIP'] || '80', 10),
        nin_slip: parseInt(configMap['DOJAH_COST_NIN_ADVANCE'] || '85', 10),
        bvn: parseInt(configMap['DOJAH_COST_BVN'] || '70', 10),
        bvn_advance: parseInt(configMap['DOJAH_COST_BVN_ADVANCE'] || '90', 10),
        cac: parseInt(configMap['DOJAH_COST_CAC'] || '85', 10),
        phone: parseInt(configMap['DOJAH_COST_PHONE'] || '35', 10),
        nuban: parseInt(configMap['DOJAH_COST_NUBAN'] || '0', 10),
      };

      const adminLogs = await this.verifyLogRepository.find({
        where: { org_id: orgId, environment: Environment.LIVE, status: VerificationStatus.SUCCESS },
      });
      adminCallsCount = adminLogs.length;
      for (const log of adminLogs) {
        const sType = (log.serviceType || '').toLowerCase();
        adminUsageCost += dojahCosts[sType] || 0;
      }
    }

    const bvnLive = await this.getEffectiveRate(orgId, 'bvn', false);
    const ninLive = await this.getEffectiveRate(orgId, 'nin', false);
    const nubanLive = await this.getEffectiveRate(orgId, 'nuban', false);

    const bvnCache = await this.getEffectiveRate(orgId, 'bvn', true);
    const ninCache = await this.getEffectiveRate(orgId, 'nin', true);
    const nubanCache = await this.getEffectiveRate(orgId, 'nuban', true);

    const configs = await this.configRepository.find();
    const configMap: Record<string, string> = {};
    configs.forEach(c => configMap[c.key] = c.value);

    const bonusActive = configMap['BONUS_DISCOUNT_ACTIVE'] === 'true';
    const bonusTitle = configMap['BONUS_DISCOUNT_TITLE'] || 'Flash Sale Active';
    const bonusPercent = parseInt(configMap['BONUS_DISCOUNT_PERCENT'] || '0', 10);

    const orgDva = (org?.complianceData as any)?.dva;

    return {
      isAdmin,
      unlimitedUsage: isAdmin,
      adminUsageCost: isAdmin ? adminUsageCost : undefined,
      adminCallsCount: isAdmin ? adminCallsCount : undefined,
      live: {
        balance: isAdmin ? 0 : (liveWallet ? Number(liveWallet.balance) : 0),
        currency: 'NGX',
      },
      sandbox: {
        balance: sandboxWallet ? Number(sandboxWallet.balance) : 0,
        currency: 'NGX',
      },
      dedicatedVirtualAccount: orgDva?.accountNumber ? {
        bankName: orgDva.bankName || 'Dedicated Virtual Account',
        accountNumber: orgDva.accountNumber,
        accountName: orgDva.accountName || `${org?.name || 'Verixa'} / Settlement`,
        status: 'active',
        note: 'Funds transferred to this account auto-credit your Live NGX balance instantly via Paystack.',
        isCustom: true,
      } : null,
      tier: org?.tier || OrganizationTier.STARTER,
      rates: {
        bvn: bvnLive.effectiveRate,
        nin: ninLive.effectiveRate,
        nuban: nubanLive.effectiveRate,
        live: {
          bvn: bvnLive.effectiveRate,
          nin: ninLive.effectiveRate,
          nuban: nubanLive.effectiveRate,
        },
        cache: {
          bvn: bvnCache.effectiveRate,
          nin: ninCache.effectiveRate,
          nuban: nubanCache.effectiveRate,
        },
        cacheSavingsPercent: Math.round(((bvnLive.effectiveRate - bvnCache.effectiveRate) / bvnLive.effectiveRate) * 100),
      },
      bonusPromotion: bonusActive && bonusPercent > 0 ? {
        active: true,
        title: bonusTitle,
        discountPercent: bonusPercent,
      } : null,
    };
  }

  async getTransactions(orgId: string, filter?: 'all' | 'deposits' | 'deductions') {
    const wallets = await this.walletRepository.find({ where: { org_id: orgId } });
    if (!wallets.length) return [];

    const walletIds = wallets.map((w) => w.id);
    const qb = this.transactionRepository.createQueryBuilder('tx')
      .where('tx.wallet_id IN (:...walletIds)', { walletIds })
      .orderBy('tx.createdAt', 'DESC')
      .take(100);

    if (filter === 'deposits') {
      qb.andWhere('tx.amount > 0');
      qb.andWhere("tx.description NOT ILIKE 'refund%'");
      qb.andWhere("tx.referenceId NOT ILIKE 'ref_%'");
    } else if (filter === 'deductions') {
      qb.andWhere('tx.amount < 0');
    }

    const transactions = await qb.getMany();

    return transactions.map((t) => {
      const amount = Number(t.amount);
      const desc = (t.description || '').toLowerCase();
      const isRefund = desc.startsWith('refund') || (t.referenceId || '').toLowerCase().startsWith('ref_');
      const isDeposit = amount > 0 && !isRefund;
      let channel = 'API Query';
      if (isRefund) {
        channel = 'System Reversal';
      } else if (isDeposit) {
        if (desc.includes('dva') || desc.includes('bank') || desc.includes('transfer')) {
          channel = 'Bank Transfer (DVA)';
        } else if (desc.includes('faucet') || desc.includes('sandbox')) {
          channel = 'Sandbox Faucet';
        } else {
          channel = 'Card Checkout';
        }
      }
      return {
        id: t.id,
        amount,
        status: t.status,
        referenceId: t.referenceId,
        description: t.description,
        type: isRefund ? 'refund' : isDeposit ? 'deposit' : 'deduction',
        channel,
        createdAt: t.createdAt,
      };
    });
  }

  async provisionDedicatedAccount(orgId: string, nin: string, phone: string) {
    const org = await this.orgRepository.findOne({ where: { id: orgId } });
    if (!org) {
      throw new BadRequestException('Organization not found');
    }

    const customerCode = await this.paystackService.createCustomer(
      `org-${org.id.slice(0, 8)}@verixaid.com`,
      org.name,
      phone
    );

    const account = await this.paystackService.createDedicatedAccount(customerCode, {
      nin,
      phone,
      orgName: org.name,
    });

    org.complianceData = {
      ...(org.complianceData || {}),
      nin,
      phone,
      dva: {
        bankName: account.bank,
        accountNumber: account.accountNumber,
        accountName: account.accountName,
        customerCode,
        provisionedAt: new Date().toISOString(),
      },
    };
    await this.orgRepository.save(org);

    return {
      message: 'Dedicated account provisioned successfully',
      dedicatedVirtualAccount: {
        bankName: account.bank,
        accountNumber: account.accountNumber,
        accountName: account.accountName,
        status: 'active',
        note: 'Funds transferred to this account auto-credit your Live NGX balance instantly via Paystack.',
        isCustom: true,
      },
    };
  }

  async deductCredits(orgId: string, environment: Environment, amount: number, referenceId: string): Promise<void> {
    const targetEnv = String(environment).toLowerCase() === 'live' ? Environment.LIVE : Environment.SANDBOX;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      let wallet = await queryRunner.manager.findOne(Wallet, {
        where: { org_id: orgId, environment: targetEnv },
        lock: { mode: 'pessimistic_write' },
      });

      if (!wallet) {
        wallet = new Wallet();
        wallet.org_id = orgId;
        wallet.environment = targetEnv;
        wallet.balance = 0;
        await queryRunner.manager.save(wallet);
      }

      // Check if this is an admin organization
      const isAdmin = await this.isSuperAdminOrg(orgId);

      // Check organization overdraft / postpaid allowance
      const org = await queryRunner.manager.findOne(Organization, { where: { id: orgId } });
      const allowOverdraft = 
        isAdmin ||
        org?.complianceData?.allowOverdraft === true || 
        org?.complianceData?.postpaidEnabled === true ||
        org?.id === 'efc85dad-a353-4a80-a0ab-37ba9a6f1a24' ||
        org?.name?.toLowerCase().includes('trustbricks');

      const overdraftLimit = org?.complianceData?.overdraftLimit ?? 500000;
      const currentBalance = Number(wallet.balance) || 0;

      // Regular users are subject to wallet balance checks; admin bypasses all balance checks
      if (!isAdmin) {
        if (!allowOverdraft && currentBalance < amount) {
          throw new BadRequestException(`Insufficient NGX balance. Required: ${amount} NGX, Available: ${currentBalance} NGX`);
        }

        if (allowOverdraft && (currentBalance - amount) < -overdraftLimit) {
          throw new BadRequestException(`Postpaid overdraft limit exceeded (-₦${overdraftLimit.toLocaleString()}). Current balance: ${currentBalance} NGX`);
        }

        wallet.balance = currentBalance - amount;
      } else {
        // Admin balance is kept at 0; usage is recorded directly at Dojah pricing
        wallet.balance = 0;
      }

      await queryRunner.manager.save(wallet);

      const transaction = new Transaction();
      transaction.wallet_id = wallet.id;
      transaction.amount = -amount;
      transaction.status = TransactionStatus.COMPLETED;
      transaction.referenceId = referenceId;
      transaction.description = isAdmin 
        ? `Admin Direct Verification (${targetEnv.toUpperCase()})` 
        : `API Verification (${targetEnv.toUpperCase()})`;

      await queryRunner.manager.save(transaction);
      await queryRunner.commitTransaction();

      // Dispatch low balance warning if live wallet dips below threshold (skip for admin)
      if (!isAdmin && targetEnv === Environment.LIVE && Number(wallet.balance) < 1000) {
        this.orgRepository.findOne({ where: { id: orgId }, relations: { users: true } }).then((org) => {
          if (org?.users?.length) {
            org.users.forEach((u) => {
              this.notificationsService.sendLowBalanceEmail(u.email, org.name, Number(wallet.balance)).catch(() => {});
            });
          }
        }).catch(() => {});
      }
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new InternalServerErrorException('Failed to process billing deduction');
    } finally {
      await queryRunner.release();
    }
  }

  async refundCredits(orgId: string, environment: Environment, amount: number, originalReferenceId: string, description?: string): Promise<void> {
    const targetEnv = String(environment).toLowerCase() === 'live' ? Environment.LIVE : Environment.SANDBOX;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const wallet = await queryRunner.manager.findOne(Wallet, {
        where: { org_id: orgId, environment: targetEnv },
        lock: { mode: 'pessimistic_write' },
      });

      if (!wallet) return;

      wallet.balance = Number(wallet.balance) + amount;
      await queryRunner.manager.save(wallet);

      const refundTx = new Transaction();
      refundTx.wallet_id = wallet.id;
      refundTx.amount = amount;
      refundTx.status = TransactionStatus.COMPLETED;
      refundTx.referenceId = `ref_${originalReferenceId}`;
      refundTx.description = description || `Refund: Upstream provider failure (${originalReferenceId.slice(0, 8)})`;

      await queryRunner.manager.save(refundTx);
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      console.error('Failed to process refund', error);
    } finally {
      await queryRunner.release();
    }
  }

  async fundSandbox(orgId: string, amount = 10000): Promise<{ balance: number }> {
    const wallet = await this.walletRepository.findOne({
      where: { org_id: orgId, environment: Environment.SANDBOX },
    });
    if (!wallet) {
      throw new NotFoundException('Sandbox wallet not found');
    }
    wallet.balance = Number(wallet.balance) + amount;
    await this.walletRepository.save(wallet);
    return { balance: wallet.balance };
  }

  async handleSuccessfulTopup(
    email: string,
    amountNgx: number,
    reference: string,
    orgId?: string,
    options?: {
      dvaAccountNumber?: string;
      customerCode?: string;
      channel?: string;
      description?: string;
    }
  ): Promise<{ credited: boolean; orgId: string; balance: number }> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let targetOrgId = orgId;
    let targetEmail = email;

    try {
      // 1. If explicit orgId passed, verify it exists
      if (targetOrgId) {
        const found = await queryRunner.manager.findOne(Organization, { where: { id: targetOrgId } });
        if (!found) targetOrgId = undefined;
      }

      // 2. If DVA account number passed, match organization's DVA
      if (!targetOrgId && options?.dvaAccountNumber) {
        const orgs = await queryRunner.manager.find(Organization);
        const match = orgs.find(
          (o) => (o.complianceData as any)?.dva?.accountNumber === options.dvaAccountNumber
        );
        if (match) {
          targetOrgId = match.id;
        }
      }

      // 3. If customerCode passed, match organization's DVA customerCode
      if (!targetOrgId && options?.customerCode) {
        const orgs = await queryRunner.manager.find(Organization);
        const match = orgs.find(
          (o) => (o.complianceData as any)?.dva?.customerCode === options.customerCode
        );
        if (match) {
          targetOrgId = match.id;
        }
      }

      // 4. If email starts with org- prefix (e.g. org-36a77080@verixaid.com)
      if (!targetOrgId && email && email.toLowerCase().startsWith('org-')) {
        const prefix = email.split('@')[0].replace(/^org-/i, '').toLowerCase();
        const orgs = await queryRunner.manager.find(Organization);
        const match = orgs.find((o) => o.id.toLowerCase().startsWith(prefix));
        if (match) {
          targetOrgId = match.id;
        }
      }

      // 5. If email matches a user in User table
      if (!targetOrgId && email) {
        const user = await queryRunner.manager.findOne(User, { where: { email } });
        if (user) {
          targetOrgId = user.org_id;
        }
      }

      // 6. Do not blindly credit unrelated organizations on unmatched webhook/poller payloads
      if (!targetOrgId) {
        throw new Error('Organization not found for topup webhook');
      }

      const wallet = await queryRunner.manager.findOne(Wallet, {
        where: { org_id: targetOrgId, environment: Environment.LIVE },
        lock: { mode: 'pessimistic_write' },
      });

      if (!wallet) {
        throw new Error('Live wallet not found');
      }

      const existingTx = await queryRunner.manager.findOne(Transaction, { where: { referenceId: reference } });
      if (existingTx) {
        await queryRunner.rollbackTransaction();
        return { credited: false, orgId: targetOrgId, balance: Number(wallet.balance) };
      }

      wallet.balance = Number(wallet.balance) + amountNgx;
      await queryRunner.manager.save(wallet);

      const isDva = options?.channel === 'dedicated_nuban' ||
        options?.description?.toLowerCase().includes('dva') ||
        Boolean(options?.dvaAccountNumber);

      const transaction = new Transaction();
      transaction.wallet_id = wallet.id;
      transaction.amount = amountNgx;
      transaction.status = TransactionStatus.COMPLETED;
      transaction.referenceId = reference;
      transaction.description = options?.description || (isDva ? 'Dedicated Bank Transfer (DVA)' : 'Paystack Top-up / Payment');
      await queryRunner.manager.save(transaction);

      await queryRunner.commitTransaction();

      // Resolve real user email(s) so synthetic org-xxx@verixaid.com Paystack emails still notify the actual user
      const orgWithUsers = await this.orgRepository.findOne({
        where: { id: targetOrgId },
        relations: { users: true },
      });
      const recipientEmail =
        orgWithUsers?.users?.[0]?.email ||
        (targetEmail && !targetEmail.toLowerCase().startsWith('org-') ? targetEmail : null);

      if (recipientEmail) {
        await this.notificationsService.sendTopUpSuccessEmail(recipientEmail, amountNgx, wallet.balance).catch(() => {});
      }

      this.dispatchClientWebhook(targetOrgId, {
        reference,
        amount: amountNgx,
        currency: 'NGN',
        balance: wallet.balance,
      });

      return { credited: true, orgId: targetOrgId, balance: Number(wallet.balance) };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async syncDvaDeposits(orgId: string): Promise<{
    success: boolean;
    syncedCount: number;
    creditedAmount: number;
    currentBalance: number;
    message: string;
  }> {
    const org = await this.orgRepository.findOne({ where: { id: orgId }, relations: { users: true } });
    if (!org) {
      throw new BadRequestException('Organization not found');
    }

    const dva = (org.complianceData as any)?.dva;
    let customerCode = dva?.customerCode;
    const orgPrefixEmail = `org-${org.id.slice(0, 8)}@verixaid.com`;
    const userEmails = (org.users || []).map((u) => u.email).filter(Boolean);

    // If customerCode wasn't stored previously, attempt to fetch it from Paystack
    if (!customerCode) {
      const custInfo = await this.paystackService.getCustomerDetails(orgPrefixEmail);
      if (custInfo?.customerCode) {
        customerCode = custInfo.customerCode;
        org.complianceData = {
          ...(org.complianceData || {}),
          dva: {
            ...(dva || {}),
            customerCode,
          },
        };
        await this.orgRepository.save(org);
      }
    }

    let allTxs: any[] = [];
    if (customerCode) {
      const txs = await this.paystackService.fetchCustomerTransactions(customerCode);
      allTxs.push(...txs);
    }

    // Also fetch transactions via recent transactions list (matches by account number or customer email)
    const recentTxs = await this.paystackService.fetchRecentTransactions(50);
    const seenRefs = new Set(allTxs.map((t) => t.reference));

    for (const r of recentTxs) {
      const isAccountMatch = dva?.accountNumber && r.dvaAccountNumber === dva.accountNumber;
      const isEmailMatch = r.customerEmail && (
        r.customerEmail.toLowerCase() === orgPrefixEmail.toLowerCase() ||
        userEmails.some((ue) => ue.toLowerCase() === r.customerEmail?.toLowerCase())
      );
      const isCodeMatch = customerCode && r.customerCode === customerCode;

      if ((isAccountMatch || isEmailMatch || isCodeMatch) && !seenRefs.has(r.reference)) {
        allTxs.push(r);
        seenRefs.add(r.reference);
      }
    }

    let syncedCount = 0;
    let creditedAmount = 0;

    for (const tx of allTxs) {
      if (tx.status === 'success') {
        const exists = await this.transactionRepository.findOne({ where: { referenceId: tx.reference } });
        if (!exists) {
          await this.handleSuccessfulTopup(
            tx.customerEmail || orgPrefixEmail,
            tx.amount,
            tx.reference,
            orgId,
            {
              dvaAccountNumber: dva?.accountNumber,
              customerCode: customerCode || dva?.customerCode,
              channel: tx.channel || 'dedicated_nuban',
              description: 'Dedicated Bank Transfer (DVA Sync)',
            }
          );
          syncedCount++;
          creditedAmount += tx.amount;
        }
      }
    }

    const balanceData = await this.getBalance(orgId);
    return {
      success: true,
      syncedCount,
      creditedAmount,
      currentBalance: balanceData.live.balance,
      message: syncedCount > 0
        ? `Successfully credited ${syncedCount} deposit(s) totaling ₦${creditedAmount.toLocaleString()} to your balance.`
        : 'All bank deposits are currently up to date.',
    };
  }

  async verifyPayment(reference: string, orgId?: string) {
    // 1. Check local DB first
    const existingTx = await this.transactionRepository.findOne({
      where: { referenceId: reference },
      relations: { wallet: true },
    });

    if (existingTx && existingTx.status === TransactionStatus.COMPLETED) {
      return {
        status: 'success',
        reference: existingTx.referenceId,
        paymentStatus: 'COMPLETED',
        amount: existingTx.amount,
        currency: 'NGN',
        description: existingTx.description,
        paidAt: existingTx.createdAt,
      };
    }

    // 2. Query Paystack directly for live verification
    const paystackRes = await this.paystackService.verifyTransaction(reference);
    if (!paystackRes) {
      throw new NotFoundException(`Payment reference ${reference} not found or verification failed`);
    }

    if (paystackRes.status === 'success') {
      await this.handleSuccessfulTopup(paystackRes.customerEmail || '', paystackRes.amount, reference, orgId);
      return {
        status: 'success',
        reference: paystackRes.reference,
        paymentStatus: 'COMPLETED',
        amount: paystackRes.amount,
        currency: 'NGN',
        description: 'Paystack Verified Checkout',
        paidAt: paystackRes.paidAt || new Date().toISOString(),
      };
    }

    return {
      status: 'success',
      reference: paystackRes.reference,
      paymentStatus: paystackRes.status.toUpperCase(),
      amount: paystackRes.amount,
      currency: 'NGN',
      description: 'Paystack Checkout Incomplete',
      paidAt: paystackRes.paidAt || null,
    };
  }

  private async dispatchClientWebhook(orgId: string, data: any) {
    try {
      const envConfig = await this.envConfigRepository.findOne({
        where: { org_id: orgId, environment: Environment.LIVE },
      });
      if (!envConfig || !envConfig.webhookUrl) return;

      const payload = {
        event: 'payment.completed',
        timestamp: new Date().toISOString(),
        data,
      };
      const secret = envConfig.webhookSecret || 'secret';
      const signature = crypto.createHmac('sha256', secret).update(JSON.stringify(payload)).digest('hex');

      axios.post(envConfig.webhookUrl, payload, {
        headers: {
          'Content-Type': 'application/json',
          'X-Verixa-Signature': signature,
        },
        timeout: 5000,
      }).catch(err => {
        this.logger.warn(`Failed to dispatch client webhook to ${envConfig.webhookUrl}: ${err.message}`);
      });
    } catch {
      // Ignore webhook failure
    }
  }
}
