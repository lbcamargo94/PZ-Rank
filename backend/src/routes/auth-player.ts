import { Router } from 'express';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { supabase } from '../supabase';
import { sendPasswordResetEmail, sendVerificationEmail, sendOtpEmail } from '../lib/email';
import { validatePassword } from '../lib/password';
import { config } from '../config';
import { statusAfterVerification } from '../lib/bannedIdentities';

const router = Router();

// GET /auth/player/verify?token=XXX — verifica email do jogador
router.get('/verify', async (req: Request, res: Response): Promise<void> => {
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!token) {
    res.status(400).json({ error: 'Token inválido.' });
    return;
  }

  const now = new Date().toISOString();

  const { data: tokenRow, error: tokenError } = await supabase
    .from('player_tokens')
    .select('id, player_id, expires_at, used_at')
    .eq('token', token)
    .eq('type', 'verify')
    .maybeSingle();

  if (tokenError || !tokenRow) {
    res.status(400).json({ error: 'Token inválido ou não encontrado.' });
    return;
  }

  const row = tokenRow as { id: number; player_id: number; expires_at: string; used_at: string | null };

  if (row.used_at) {
    res.status(400).json({ error: 'Token já utilizado.' });
    return;
  }
  if (now > row.expires_at) {
    res.status(400).json({ error: 'Token expirado.' });
    return;
  }

  // Marca token como usado e verifica o email do jogador. Marcado na lista de
  // banidos (players.ban_match) → continua pendente pra revisão da moderação.
  const nextStatus = await statusAfterVerification(row.player_id);
  await Promise.all([
    supabase.from('player_tokens').update({ used_at: now }).eq('id', row.id),
    supabase.from('players').update({ email_verified_at: now, status: nextStatus }).eq('id', row.player_id),
  ]);

  res.json({ message: nextStatus === 'approved'
    ? 'Email verificado com sucesso! Sua conta já está ativa.'
    : 'Email verificado! Seu cadastro está em análise pela moderação.' });
});

// POST /auth/player/resend-verification — reenvia email de verificação
router.post('/resend-verification', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body as { email?: string };
  if (!email?.trim()) {
    res.status(400).json({ error: 'Email é obrigatório.' });
    return;
  }

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, email, email_verified_at')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  // Resposta genérica para não revelar se o email existe
  if (!player || (player as { email_verified_at?: string | null }).email_verified_at) {
    res.json({ message: 'Se o email existir e ainda não estiver verificado, um novo link foi enviado.' });
    return;
  }

  const row = player as { id: number; nick: string; email: string };
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  await supabase.from('player_tokens').insert([{
    player_id:  row.id,
    token,
    type:       'verify',
    expires_at: expiresAt,
  }]);

  await sendVerificationEmail(row.email, row.nick, token).catch(err =>
    console.error('[resend-verification] Falha ao enviar email:', err)
  );

  res.json({ message: 'Se o email existir e ainda não estiver verificado, um novo link foi enviado.' });
});

const COOKIE_NAME    = 'player_session';
const COOKIE_30D_MS  = 30 * 24 * 60 * 60 * 1000;
const COOKIE_7D_MS   =  7 * 24 * 60 * 60 * 1000;
const IS_PROD        = process.env.NODE_ENV !== 'development';

function cookieOpts(maxAgeMs?: number): import('express').CookieOptions {
  return {
    httpOnly:  true,
    secure:    IS_PROD,
    sameSite:  'lax',
    path:      '/',
    ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
  };
}

// POST /auth/player/login — email + senha → cookie HttpOnly + player_token
router.post('/login', async (req: Request, res: Response): Promise<void> => {
  const { email, password, rememberMe } = req.body as { email?: string; password?: string; rememberMe?: boolean };
  if (!email?.trim() || !password) {
    res.status(400).json({ error: 'Email e senha são obrigatórios.' });
    return;
  }

  const { data: player, error } = await supabase
    .from('players')
    .select('id, nick, email, password_hash, email_verified_at, status, blocked, is_supporter, deleted_at, player_token')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  if (error || !player) {
    res.status(401).json({ error: 'Email ou senha incorretos.' });
    return;
  }

  const row = player as {
    id: number; nick: string; email: string; password_hash: string | null;
    email_verified_at: string | null; status: string; blocked: boolean;
    is_supporter: boolean; deleted_at: string | null; player_token: string;
  };

  if (!row.password_hash) {
    res.status(401).json({ error: 'Esta conta não possui senha. Use o Companion com seu nick.' });
    return;
  }

  const valid = await bcrypt.compare(password, row.password_hash);
  if (!valid) {
    res.status(401).json({ error: 'Email ou senha incorretos.' });
    return;
  }

  if (!row.email_verified_at) {
    res.status(403).json({
      error: 'Email não verificado. Peça um novo código de verificação.',
      error_code: 'email_not_verified',
    });
    return;
  }
  if (row.deleted_at) {
    res.status(403).json({ error: 'Conta removida do ranking.' });
    return;
  }
  if (row.blocked) {
    res.status(403).json({ error: 'Conta bloqueada. Contate um moderador.' });
    return;
  }
  if (row.status !== 'approved') {
    res.status(403).json({ error: 'Conta aguardando aprovação de um moderador.' });
    return;
  }

  let playerToken = row.player_token;
  if (!playerToken) {
    playerToken = crypto.randomBytes(16).toString('hex');
    await supabase.from('players').update({ player_token: playerToken }).eq('id', row.id);
  }

  const persist   = rememberMe === true;
  const expiresIn = persist ? '30d' : '7d';
  const maxAge    = persist ? COOKIE_30D_MS : COOKIE_7D_MS;

  const token = jwt.sign(
    { sub: String(row.id), type: 'player', nick: row.nick },
    config.playerJwtSecret,
    { expiresIn },
  );

  // Cookie HttpOnly — não acessível via JavaScript (proteção contra XSS)
  res.cookie(COOKIE_NAME, token, cookieOpts(maxAge));

  // Retorna dados de UI sem expor o JWT no body
  res.json({ player_token: playerToken, player_id: row.id, nick: row.nick, is_supporter: row.is_supporter ?? false });
});

// POST /auth/player/logout — apaga o cookie de sessão
router.post('/logout', (_req: Request, res: Response): void => {
  res.clearCookie(COOKIE_NAME, cookieOpts());
  res.status(204).end();
});

// POST /auth/player/forgot-password — solicita redefinição de senha
router.post('/forgot-password', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body as { email?: string };
  if (!email?.trim()) {
    res.status(400).json({ error: 'Email é obrigatório.' });
    return;
  }

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, email, password_hash')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  // Resposta genérica para não revelar se o email existe
  const GENERIC = { message: 'Se o email estiver cadastrado, você receberá as instruções em breve.' };

  if (!player || !(player as { password_hash?: string | null }).password_hash) {
    res.json(GENERIC);
    return;
  }

  const row = player as { id: number; nick: string; email: string };
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1h

  await supabase.from('player_tokens').insert([{
    player_id:  row.id,
    token,
    type:       'reset',
    expires_at: expiresAt,
  }]);

  await sendPasswordResetEmail(row.email, row.nick, token).catch(err =>
    console.error('[forgot-password] Falha ao enviar email:', err)
  );

  res.json(GENERIC);
});

// POST /auth/player/activate — ativa conta legada (primeiro acesso, define senha via token do moderador)
router.post('/activate', async (req: Request, res: Response): Promise<void> => {
  const { token, password } = req.body as { token?: string; password?: string };
  if (!token?.trim()) { res.status(400).json({ error: 'Token é obrigatório.' }); return; }
  const activateErr = validatePassword(password ?? '');
  if (activateErr) { res.status(400).json({ error: activateErr }); return; }

  const now = new Date().toISOString();

  const { data: tokenRow, error: tokenError } = await supabase
    .from('player_tokens')
    .select('id, player_id, expires_at, used_at')
    .eq('token', token.trim())
    .eq('type', 'activate')
    .maybeSingle();

  if (tokenError || !tokenRow) {
    res.status(400).json({ error: 'Link inválido ou não encontrado.' });
    return;
  }

  const row = tokenRow as { id: number; player_id: number; expires_at: string; used_at: string | null };

  if (row.used_at) {
    res.status(400).json({ error: 'Este link já foi utilizado.' });
    return;
  }
  if (now > row.expires_at) {
    res.status(400).json({ error: 'Link expirado. Solicite um novo link de ativação a um moderador.' });
    return;
  }

  const password_hash = await bcrypt.hash(password!, 10);

  const nextStatus = await statusAfterVerification(row.player_id);
  await Promise.all([
    supabase.from('player_tokens').update({ used_at: now }).eq('id', row.id),
    supabase.from('players').update({ password_hash, email_verified_at: now, status: nextStatus }).eq('id', row.player_id),
  ]);

  res.json({ message: nextStatus === 'approved'
    ? 'Conta ativada com sucesso! Agora faça login no Companion com seu email e senha.'
    : 'Conta ativada! Seu cadastro está em análise pela moderação.' });
});

// POST /auth/player/reset-password — redefine senha com token
router.post('/reset-password', async (req: Request, res: Response): Promise<void> => {
  const { token, password } = req.body as { token?: string; password?: string };
  if (!token?.trim()) { res.status(400).json({ error: 'Token é obrigatório.' }); return; }
  const resetErr = validatePassword(password ?? '');
  if (resetErr) { res.status(400).json({ error: resetErr }); return; }

  const now = new Date().toISOString();

  const { data: tokenRow, error: tokenError } = await supabase
    .from('player_tokens')
    .select('id, player_id, expires_at, used_at')
    .eq('token', token.trim())
    .eq('type', 'reset')
    .maybeSingle();

  if (tokenError || !tokenRow) {
    res.status(400).json({ error: 'Token inválido ou não encontrado.' });
    return;
  }

  const row = tokenRow as { id: number; player_id: number; expires_at: string; used_at: string | null };

  if (row.used_at) {
    res.status(400).json({ error: 'Token já utilizado.' });
    return;
  }
  if (now > row.expires_at) {
    res.status(400).json({ error: 'Token expirado. Solicite um novo link.' });
    return;
  }

  const password_hash = await bcrypt.hash(password!, 10);

  // O link chegou pelo email do jogador: usá-lo prova que o email é dele. Conta ainda
  // não verificada (ex.: o código do cadastro expirou) fica verificada aqui, com o mesmo
  // status que a verificação normal daria (lista de banidos → pendente).
  const { data: playerData } = await supabase
    .from('players')
    .select('email_verified_at, status')
    .eq('id', row.player_id)
    .maybeSingle();
  const pRow = playerData as { email_verified_at: string | null; status: string } | null;
  const playerUpdate: Record<string, unknown> = { password_hash };
  if (pRow && !pRow.email_verified_at) {
    playerUpdate.email_verified_at = now;
    // Só sai de "pendente": conta rejeitada pela moderação continua rejeitada.
    if (pRow.status === 'pending') playerUpdate.status = await statusAfterVerification(row.player_id);
  }

  await Promise.all([
    supabase.from('player_tokens').update({ used_at: now }).eq('id', row.id),
    supabase.from('players').update(playerUpdate).eq('id', row.player_id),
  ]);

  res.json({ message: 'Senha redefinida com sucesso!' });
});

// POST /auth/player/otp/confirm-registration — verifica OTP de cadastro
router.post('/otp/confirm-registration', async (req: Request, res: Response): Promise<void> => {
  const { email, code } = req.body as { email?: string; code?: string };

  if (!email?.trim() || !code?.trim() || !/^\d{6}$/.test(code.trim())) {
    res.status(400).json({ error: 'Email e código de 6 dígitos são obrigatórios.' });
    return;
  }

  const now = new Date().toISOString();

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, email_verified_at')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  const playerRow = player as { id: number; nick: string; email_verified_at: string | null } | null;
  if (!playerRow) {
    res.status(400).json({ error: 'Código inválido ou expirado.' });
    return;
  }

  if (playerRow.email_verified_at) {
    res.json({ message: 'Email já verificado. Faça login para acessar o ranking.' });
    return;
  }

  const otpToken = `${playerRow.id}_otp_${code.trim()}`;

  const { data: tokenRow } = await supabase
    .from('player_tokens')
    .select('id, expires_at, used_at')
    .eq('token', otpToken)
    .eq('type', 'otp')
    .eq('player_id', playerRow.id)
    .maybeSingle();

  const otp = tokenRow as { id: number; expires_at: string; used_at: string | null } | null;

  if (!otp || otp.used_at || now > otp.expires_at) {
    res.status(400).json({ error: 'Código inválido ou expirado.' });
    return;
  }

  const nextStatus = await statusAfterVerification(playerRow.id);
  await Promise.all([
    supabase.from('player_tokens').update({ used_at: now }).eq('id', otp.id),
    supabase.from('players').update({ email_verified_at: now, status: nextStatus }).eq('id', playerRow.id),
  ]);

  res.json({ message: nextStatus === 'approved'
    ? 'Email verificado! Sua conta já está ativa.'
    : 'Email verificado! Seu cadastro está em análise pela moderação.' });
});

// POST /auth/player/otp/resend-registration — reenvia OTP de cadastro
router.post('/otp/resend-registration', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body as { email?: string };

  const GENERIC = { message: 'Se o email existir sem verificação, um novo código foi enviado.' };

  if (!email?.trim()) {
    res.status(400).json({ error: 'Email é obrigatório.' });
    return;
  }

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, email_verified_at')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  const playerRow = player as { id: number; nick: string; email_verified_at: string | null } | null;

  if (!playerRow) {
    res.json(GENERIC);
    return;
  }

  if (playerRow.email_verified_at) {
    res.status(409).json({ error: 'already_verified', message: 'Este email já está verificado. Faça login normalmente.' });
    return;
  }

  const code = String(100000 + crypto.randomInt(900000));
  const otpToken = `${playerRow.id}_otp_${code}`;
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await supabase.from('player_tokens').insert([{
    player_id:  playerRow.id,
    token:      otpToken,
    type:       'otp',
    expires_at: expiresAt,
  }]);

  try {
    await sendOtpEmail(email.trim().toLowerCase(), playerRow.nick, code, 'verify_email');
  } catch (err) {
    console.error('[resend-registration-otp] Falha ao enviar:', err);
    res.status(500).json({ error: 'Não foi possível enviar o email. Tente novamente em instantes.' });
    return;
  }

  res.json(GENERIC);
});

// POST /auth/player/claim — jogador legado (sem email/senha) vincula email + senha sem OTP
router.post('/claim', async (req: Request, res: Response): Promise<void> => {
  const { nick, email, gender } = req.body as { nick?: string; email?: string; gender?: string };

  const GENERIC = { message: 'Se o nick existir sem conta configurada, seu cadastro foi recebido.' };

  if (!nick?.trim() || !email?.trim()) {
    res.status(400).json({ error: 'Nick e email são obrigatórios.' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    res.status(400).json({ error: 'Email inválido.' });
    return;
  }

  const newEmail = email.trim().toLowerCase();

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, email, password_hash, deleted_at, blocked')
    .eq('nick', nick.trim())
    .maybeSingle();

  const row = player as {
    id: number; nick: string; email: string | null;
    password_hash: string | null; deleted_at: string | null; blocked: boolean;
  } | null;

  if (!row || row.deleted_at || row.blocked || row.email || row.password_hash) {
    res.json(GENERIC);
    return;
  }

  const { data: emailOwner } = await supabase
    .from('players')
    .select('id')
    .eq('email', newEmail)
    .neq('id', row.id)
    .maybeSingle();

  if (emailOwner) {
    res.json(GENERIC);
    return;
  }

  const { error: claimUpdateErr } = await supabase.from('players').update({
    email:  newEmail,
    status: 'pending',
    gender: gender === 'm' || gender === 'f' ? gender : null,
  }).eq('id', row.id);

  if (claimUpdateErr) {
    res.status(500).json({ error: 'Erro ao salvar dados. Tente novamente.' });
    return;
  }

  const claimCode = String(100000 + crypto.randomInt(900000));
  await supabase.from('player_tokens').insert([{
    player_id:  row.id,
    token:      `${row.id}_otp_${claimCode}`,
    type:       'otp',
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  }]);

  try {
    await sendOtpEmail(newEmail, row.nick, claimCode, 'verify_email');
  } catch (emailErr) {
    console.error('[claim] Falha ao enviar OTP:', emailErr);
    res.status(500).json({ error: 'Conta vinculada, mas falha ao enviar código de verificação. Tente "Reenviar código" em instantes.' });
    return;
  }

  res.json({ otp_pending: true, email: newEmail, message: 'Verifique seu email para confirmar a vinculação.' });
});

// POST /auth/player/otp/resend-claim — reenvia OTP para jogador legado no fluxo de vinculação
router.post('/otp/resend-claim', async (req: Request, res: Response): Promise<void> => {
  const { email } = req.body as { email?: string };

  const GENERIC = { message: 'Se o email tiver uma conta pendente de ativação, um novo código foi enviado.' };

  if (!email?.trim()) {
    res.status(400).json({ error: 'Email é obrigatório.' });
    return;
  }

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, password_hash')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  const row = player as { id: number; nick: string; password_hash: string | null } | null;

  if (!row || row.password_hash) {
    res.json(GENERIC);
    return;
  }

  const code = String(100000 + crypto.randomInt(900000));
  const otpToken = `${row.id}_otp_${code}`;
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

  await supabase.from('player_tokens').insert([{
    player_id:  row.id,
    token:      otpToken,
    type:       'otp',
    expires_at: expiresAt,
  }]);

  await sendOtpEmail(email.trim().toLowerCase(), row.nick, code, 'verify_email').catch(err =>
    console.error('[resend-claim-otp] Falha ao enviar:', err)
  );

  res.json(GENERIC);
});

// POST /auth/player/otp/confirm-claim — verifica OTP do claim e retorna token de ativação
router.post('/otp/confirm-claim', async (req: Request, res: Response): Promise<void> => {
  const { email, code } = req.body as { email?: string; code?: string };

  if (!email?.trim() || !code?.trim() || !/^\d{6}$/.test(code.trim())) {
    res.status(400).json({ error: 'Email e código de 6 dígitos são obrigatórios.' });
    return;
  }

  const now = new Date().toISOString();

  const { data: player } = await supabase
    .from('players')
    .select('id, nick, password_hash')
    .eq('email', email.trim().toLowerCase())
    .maybeSingle();

  const playerRow = player as { id: number; nick: string; password_hash: string | null } | null;

  if (!playerRow || playerRow.password_hash) {
    res.status(400).json({ error: 'Código inválido ou expirado.' });
    return;
  }

  const otpToken = `${playerRow.id}_otp_${code.trim()}`;

  const { data: tokenRow } = await supabase
    .from('player_tokens')
    .select('id, expires_at, used_at')
    .eq('token', otpToken)
    .eq('type', 'otp')
    .eq('player_id', playerRow.id)
    .maybeSingle();

  const otp = tokenRow as { id: number; expires_at: string; used_at: string | null } | null;

  if (!otp || otp.used_at || now > otp.expires_at) {
    res.status(400).json({ error: 'Código inválido ou expirado.' });
    return;
  }

  await supabase.from('player_tokens').update({ used_at: now }).eq('id', otp.id);

  // Gera token de ativação para definição de senha (30 min)
  const activateToken = crypto.randomBytes(32).toString('hex');
  const activateExpires = new Date(Date.now() + 30 * 60 * 1000).toISOString();

  await supabase.from('player_tokens').insert([{
    player_id:  playerRow.id,
    token:      activateToken,
    type:       'activate',
    expires_at: activateExpires,
  }]);

  res.json({ message: 'Código verificado!', activate_token: activateToken });
});

export default router;
