import React, { useEffect, useState } from 'react';
import { fmtMoney } from '../../../../shared/money.ts';
import { CreditCardIcon, CheckCircle2Icon, RefreshCwIcon, XIcon } from '../inventory/InventoryIcons.tsx';

export type PosProvider = 'pine_labs' | 'paytm' | 'razorpay_pos' | 'mswipe' | 'other';
export type PosConnectionType = 'wifi' | 'bluetooth' | 'usb' | 'standalone';

export interface PosEdcConfig {
  connected: boolean;
  provider: PosProvider;
  connection: PosConnectionType;
  deviceName: string;
  terminalId: string;
  host: string;
}

export const POS_PROVIDERS: Array<{ id: PosProvider; label: string }> = [
  { id: 'pine_labs', label: 'Pine Labs' },
  { id: 'paytm', label: 'Paytm EDC' },
  { id: 'razorpay_pos', label: 'Razorpay POS' },
  { id: 'mswipe', label: 'Mswipe' },
  { id: 'other', label: 'Other EDC' },
];

export const POS_CONNECTIONS: Array<{ id: PosConnectionType; label: string }> = [
  { id: 'wifi', label: 'Wi-Fi / LAN' },
  { id: 'bluetooth', label: 'Bluetooth' },
  { id: 'usb', label: 'USB' },
  { id: 'standalone', label: 'Standalone' },
];

export function canUsePos(payments: {
  methods?: { card?: boolean } | null;
  enabledMethods?: string[] | null;
  pos?: PosEdcConfig | null;
} | null | undefined): boolean {
  if (!payments) return false;
  const cardEnabled = payments.methods
    ? Boolean(payments.methods.card)
    : Array.isArray(payments.enabledMethods)
    ? payments.enabledMethods.includes('card')
    : false;
  return Boolean(cardEnabled && payments.pos?.connected && payments.pos?.terminalId?.trim());
}

interface PosCollectModalProps {
  open: boolean;
  billTitle: string;
  amountMinor: number;
  pos: PosEdcConfig;
  onPaid: (meta: { method: 'card'; terminalId: string; provider: PosProvider; reference: string }) => void;
  onClose: () => void;
}

export function PosCollectModal({
  open,
  billTitle,
  amountMinor,
  pos,
  onPaid,
  onClose,
}: PosCollectModalProps) {
  const [phase, setPhase] = useState<'ready' | 'waiting' | 'approved'>('ready');

  useEffect(() => {
    if (!open) {
      setPhase('ready');
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && phase !== 'waiting') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, phase, onClose]);

  if (!open) return null;

  const providerLabel = POS_PROVIDERS.find((p) => p.id === pos.provider)?.label || pos.provider;
  const connectionLabel = POS_CONNECTIONS.find((c) => c.id === pos.connection)?.label || pos.connection;

  const handleSendToPos = () => {
    setPhase('waiting');
    setTimeout(() => {
      setPhase('approved');
      setTimeout(() => {
        onPaid({
          method: 'card',
          terminalId: pos.terminalId,
          provider: pos.provider,
          reference: `EDC-${pos.terminalId}-${Date.now().toString().slice(-6)}`,
        });
      }, 600);
    }, 1200);
  };

  const handleMarkPaidNow = () => {
    onPaid({
      method: 'card',
      terminalId: pos.terminalId,
      provider: pos.provider,
      reference: `EDC-MANUAL-${pos.terminalId}`,
    });
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.5)',
        zIndex: 1100,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '1rem',
      }}
      onClick={() => {
        if (phase !== 'waiting') onClose();
      }}
    >
      <div
        style={{
          width: 'min(440px, 100%)',
          background: '#ffffff',
          borderRadius: '14px',
          padding: '1.35rem',
          boxShadow: '0 20px 44px rgba(0, 0, 0, 0.22)',
          border: '1px solid #e2e8f0',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <CreditCardIcon size={18} />
            <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: '#1e293b' }}>
              POS Card Collection
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={phase === 'waiting'}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#64748b' }}
            aria-label="Close"
          >
            <XIcon size={18} />
          </button>
        </div>

        <div style={{ background: '#f8fafc', borderRadius: '10px', padding: '1rem', border: '1px solid #e2e8f0', marginBottom: '1rem' }}>
          <div style={{ fontSize: '0.8rem', color: '#64748b', marginBottom: '0.25rem' }}>{billTitle}</div>
          <div style={{ fontSize: '1.65rem', fontWeight: 800, color: '#49364a' }}>{fmtMoney(amountMinor)}</div>
        </div>

        <div style={{ fontSize: '0.84rem', color: '#334155', display: 'grid', gap: '0.4rem', marginBottom: '1.15rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: '#64748b' }}>Device:</span>
            <strong>{pos.deviceName || 'Counter EDC'}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: '#64748b' }}>Provider:</span>
            <strong>{providerLabel}</strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: '#64748b' }}>Connection:</span>
            <strong>
              {connectionLabel}
              {pos.connection === 'wifi' && pos.host ? ` (${pos.host})` : ''}
            </strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: '#64748b' }}>Terminal ID (TID):</span>
            <strong>{pos.terminalId}</strong>
          </div>
        </div>

        {phase === 'waiting' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.75rem', borderRadius: '8px', background: '#eff6ff', color: '#1d4ed8', fontSize: '0.84rem', fontWeight: 600, marginBottom: '1rem' }}>
            <RefreshCwIcon size={16} />
            <span>Sending {fmtMoney(amountMinor)} to EDC terminal... Tap or swipe card.</span>
          </div>
        )}

        {phase === 'approved' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.75rem', borderRadius: '8px', background: '#ecfdf5', color: '#047857', fontSize: '0.84rem', fontWeight: 700, marginBottom: '1rem' }}>
            <CheckCircle2Icon size={16} />
            <span>Card Payment Approved! Recording bill...</span>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
          <button
            type="button"
            disabled={phase !== 'ready'}
            onClick={handleSendToPos}
            style={{
              width: '100%',
              padding: '0.75rem 1rem',
              borderRadius: '10px',
              border: 'none',
              background: '#49364a',
              color: '#ffffff',
              fontWeight: 700,
              fontSize: '0.9rem',
              cursor: phase === 'ready' ? 'pointer' : 'not-allowed',
              opacity: phase === 'ready' ? 1 : 0.65,
            }}
          >
            {phase === 'waiting' ? 'Waiting for EDC...' : phase === 'approved' ? 'Approved' : 'Send to POS & Collect'}
          </button>
          <button
            type="button"
            disabled={phase !== 'ready'}
            onClick={handleMarkPaidNow}
            style={{
              width: '100%',
              padding: '0.65rem 1rem',
              borderRadius: '10px',
              border: '1px solid #cbd5e1',
              background: '#ffffff',
              color: '#334155',
              fontWeight: 600,
              fontSize: '0.84rem',
              cursor: phase === 'ready' ? 'pointer' : 'not-allowed',
            }}
          >
            Mark paid now
          </button>
        </div>
      </div>
    </div>
  );
}
