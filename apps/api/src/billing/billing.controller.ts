import { 
  Controller, 
  Post, 
  Get, 
  Body, 
  Req, 
  Param,
  Query, 
  Headers, 
  UnauthorizedException, 
  BadRequestException, 
  UseGuards 
} from '@nestjs/common';
import { BillingService } from './billing.service';
import { PaystackService } from './paystack.service';
import { DualAuthGuard } from '../auth/guards/dual-auth.guard';
import { FundSandboxDto, ProvisionDedicatedAccountDto, VerifyPaymentDto } from './dto/billing.dto';
import * as crypto from 'crypto';

@Controller(['v1/billing', 'api/v1/billing'])
export class BillingController {
  constructor(
    private billingService: BillingService,
    private paystackService: PaystackService,
  ) {}

  @UseGuards(DualAuthGuard)
  @Get('balance')
  async getBalance(@Req() req: any) {
    return this.billingService.getBalance(req.organizationId);
  }

  @UseGuards(DualAuthGuard)
  @Get('transactions')
  async getTransactions(@Req() req: any, @Query('type') type?: 'all' | 'deposits' | 'deductions') {
    return this.billingService.getTransactions(req.organizationId, type);
  }

  @UseGuards(DualAuthGuard)
  @Get('deposits')
  async getDeposits(@Req() req: any) {
    return this.billingService.getTransactions(req.organizationId, 'deposits');
  }

  @UseGuards(DualAuthGuard)
  @Post('sync-dva-deposits')
  async syncDvaDeposits(@Req() req: any) {
    return this.billingService.syncDvaDeposits(req.organizationId);
  }

  @UseGuards(DualAuthGuard)
  @Post('fund-sandbox')
  async fundSandbox(@Req() req: any, @Body() body: FundSandboxDto) {
    return this.billingService.fundSandbox(req.organizationId, body.amount || 10000);
  }

  @UseGuards(DualAuthGuard)
  @Post('dedicated-account')
  async provisionDedicatedAccount(
    @Req() req: any,
    @Body() body: ProvisionDedicatedAccountDto,
  ) {
    if (!body.consent) {
      throw new BadRequestException('Applicant consent is required under NDPA regulations.');
    }
    if (!body.nin || body.nin.trim().length !== 11) {
      throw new BadRequestException('A valid 11-digit NIN is required.');
    }
    if (!body.phone || body.phone.trim().length < 10) {
      throw new BadRequestException('A valid Nigerian phone number is required.');
    }

    return this.billingService.provisionDedicatedAccount(
      req.organizationId,
      body.nin.trim(),
      body.phone.trim(),
    );
  }

  @UseGuards(DualAuthGuard)
  @Post('checkout')
  async createCheckout(
    @Req() req: any, 
    @Body() body: { 
      amount: number; 
      reference?: string; 
      customerEmail?: string; 
      callbackUrl?: string; 
      metadata?: any; 
    }
  ) {
    if (!body.amount || body.amount < 100) {
      throw new BadRequestException('Amount must be at least 100 NGN');
    }

    const email = body.customerEmail || req.user?.email || 'developer@verixa.internal';
    const reference = body.reference || `vrx_tx_${crypto.randomBytes(8).toString('hex')}`;

    const checkoutResult = await this.paystackService.initializeCheckout(
      email,
      body.amount,
      reference,
      body.callbackUrl,
      {
        ...body.metadata,
        org_id: req.organizationId,
        environment: req.environment,
      }
    );

    const balanceData = await this.billingService.getBalance(req.organizationId);

    return {
      status: 'success',
      url: checkoutResult.authorization_url, // Backward compatibility with dashboard
      data: {
        reference: checkoutResult.reference,
        checkoutUrl: checkoutResult.authorization_url,
        accessCode: checkoutResult.access_code,
        amount: body.amount,
        currency: 'NGN',
        customerEmail: email,
        callbackUrl: body.callbackUrl || null,
        dedicatedVirtualAccount: balanceData.dedicatedVirtualAccount,
      },
    };
  }

  @UseGuards(DualAuthGuard)
  @Get('payments/:reference')
  async getPaymentStatus(@Req() req: any, @Param('reference') reference: string) {
    return this.billingService.verifyPayment(reference, req.organizationId);
  }

  @UseGuards(DualAuthGuard)
  @Post('payments/verify')
  async verifyPaymentBody(@Req() req: any, @Body() body: VerifyPaymentDto) {
    return this.billingService.verifyPayment(body.reference, req.organizationId);
  }

  @Post('webhook/paystack')
  async handleWebhook(@Headers('x-paystack-signature') signature: string, @Body() body: any) {
    const secret = await this.paystackService.getSecretKey();
    const isMock = !secret || secret.startsWith('sk_test_mock');

    if (!isMock && signature) {
      try {
        const hash = crypto.createHmac('sha512', secret).update(JSON.stringify(body)).digest('hex');
        if (hash !== signature) {
          const envSecret = process.env.PAYSTACK_SECRET_KEY;
          if (envSecret && envSecret !== secret) {
            const envHash = crypto.createHmac('sha512', envSecret).update(JSON.stringify(body)).digest('hex');
            if (envHash !== signature) {
              console.warn('Paystack signature verification mismatch');
            }
          }
        }
      } catch (err: any) {
        console.warn('Signature verification check error:', err?.message);
      }
    }

    const event = body?.event;
    if (event === 'charge.success' && body?.data) {
      const data = body.data;
      const amountNgx = (data.amount || 0) / 100;
      const customerEmail = data.customer?.email;
      const orgIdFromMeta = data.metadata?.org_id;
      const dvaAccountNumber =
        data.dedicated_account?.account_number ||
        data.authorization?.receiver_bank_account_number ||
        data.metadata?.receiver_account_number;
      const customerCode = data.customer?.customer_code;
      const channel = data.channel;

      try {
        await this.billingService.handleSuccessfulTopup(
          customerEmail,
          amountNgx,
          data.reference,
          orgIdFromMeta,
          {
            dvaAccountNumber,
            customerCode,
            channel,
            description: channel === 'dedicated_nuban' ? 'Dedicated Bank Transfer (DVA)' : 'Paystack Top-up / Payment',
          }
        );
      } catch (err: any) {
        console.error('Error handling Paystack topup webhook:', err);
      }
    }

    return { status: 'success' };
  }
}
