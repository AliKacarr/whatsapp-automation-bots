// RoTaKip kişisel hesapları (accounts koleksiyonu).
//
// Kimlik ve şifre accounts içindedir; users_<readingGroupId> yalnızca grup üyeliğidir ve
// _id'si hesabın _id'siyle aynıdır. Üyelikteki name/profileImage/username hesabın kopyasıdır.
// Kurallar RoTaKip sunucusundaki modules/accounts ile aynı tutulmalıdır
// (account-username.js, account.models.js, membership.service.js).
const { randomBytes } = require('crypto');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');

const ACCOUNTS_COLLECTION = 'accounts';
const DEFAULT_PROFILE_IMAGE = '/images/default.png';
const BCRYPT_COST = 12;
const NAME_MAX_LENGTH = 40;
const USERNAME_MIN_LENGTH = 3;
const USERNAME_MAX_LENGTH = 30;
// Çakışmada eklenecek sayı için ayrılan yer.
const USERNAME_BASE_MAX_LENGTH = USERNAME_MAX_LENGTH - 4;
const MAX_CREATE_ATTEMPTS = 5;
const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'yonetici', 'rotakip', 'destek', 'support', 'root', 'system',
  'sistem', 'api', 'www', 'sayfam', 'gruplar', 'grup', 'kitaplik', 'tefekkur', 'tesbihat', 'videolar'
]);
const TURKISH_ASCII = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };

/** accounts.usernameLower anahtarı: "İsmail" ile "ismail" aynı anahtara düşer. */
function usernameKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim().normalize('NFC').toLowerCase().replace(/\u0307/g, '');
}

/** Ad bir telefon numarasıysa ("+90 506 039 69 90") ülke kodlu rakamları ("905060396990"), değilse '' döner. */
function phoneDigitsFromName(source) {
  // WhatsApp numaraları görünmez yön işaretleriyle (U+202A, U+202C…) gelebilir.
  const text = String(source || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!/^\+?[\d\s().\-\u2010-\u2013]+$/.test(text)) return '';
  let digits = text.replace(/\D/g, '').replace(/^00/, '');
  if (/^05\d{9}$/.test(digits)) digits = `9${digits}`;
  else if (/^5\d{9}$/.test(digits)) digits = `90${digits}`;
  return /^\d{10,15}$/.test(digits) ? digits : '';
}

/** WhatsApp adından RoTaKip kurallarına uyan kullanıcı adı tabanı: "Ahmet Yılmaz" → "ahmet.yilmaz" */
function suggestUsernameBase(source) {
  const phoneDigits = phoneDigitsFromName(source);
  if (phoneDigits) return phoneDigits;
  const raw = usernameKey(String(source || '').split('@')[0])
    .replace(/[çğıöşüâîû]/g, letter => TURKISH_ASCII[letter])
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._]+/g, '.')
    .replace(/[._]{2,}/g, '.')
    .replace(/^[._]+|[._]+$/g, '');
  const base = raw.slice(0, USERNAME_BASE_MAX_LENGTH).replace(/[._]+$/g, '');
  if (base.length < USERNAME_MIN_LENGTH || RESERVED_USERNAMES.has(base)) {
    return `okur${base}`.slice(0, USERNAME_BASE_MAX_LENGTH);
  }
  return base;
}

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, NAME_MAX_LENGTH).trim();
}

/** Hem sitede (accounts) hem de gruptaki kopyalarda boş olan ilk kullanıcı adı. */
async function nextAvailableUsername(accounts, users, base) {
  for (let suffix = 1; suffix <= 9999; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}${suffix}`;
    if (await accounts.findOne({ usernameLower: candidate }, { projection: { _id: 1 } })) continue;
    if (await users.findOne({ username: candidate }, { projection: { _id: 1 } })) continue;
    return candidate;
  }
  throw new Error('Benzersiz otomatik kullanıcı adı üretilemedi.');
}

/**
 * WhatsApp'tan gelen yeni kişi için hesabı ve aynı _id ile grup üyeliğini açar.
 * İlk şifre rastgeledir ve hiçbir yere yazılmaz; kişi girmek istediğinde yönetici yeni şifre belirler.
 *
 * @param {() => Promise<object|null>} findExisting - Her denemeden önce çağrılır; null olmayan
 *   sonuç (ör. aynı kişi bu arada eklenmiş) olduğu gibi döndürülür.
 */
async function createAccountWithMembership(db, {
  readingGroupId,
  phone,
  voterLid,
  pushName,
  findExisting = async () => null
}) {
  const identity = phone || voterLid;
  if (!identity) return { user: null, reason: 'missing_identity' };

  const accounts = db.collection(ACCOUNTS_COLLECTION);
  const users = db.collection(`users_${readingGroupId}`);
  const whatsappName = normalizeName(pushName);
  const name = whatsappName || identity;
  const usernameBase = suggestUsernameBase(whatsappName);
  const passwordHash = await bcrypt.hash(randomBytes(24).toString('base64url'), BCRYPT_COST);

  for (let attempt = 1; attempt <= MAX_CREATE_ATTEMPTS; attempt += 1) {
    const existing = await findExisting();
    if (existing) return existing;

    const _id = new ObjectId();
    const username = await nextAvailableUsername(accounts, users, usernameBase);
    const now = new Date();
    const user = {
      _id,
      name,
      profileImage: DEFAULT_PROFILE_IMAGE,
      username,
      authority: 'member',
      visibility: 'aktif',
      lastLoginDate: null,
      lastCongratulatedLeague: 'Bronz',
      phone: phone || null,
      readingGoal: null,
      lastSeenAnnouncementAt: null
    };
    if (voterLid) user.voterLid = voterLid;

    let accountCreated = false;
    try {
      await accounts.insertOne({
        _id,
        username,
        usernameLower: usernameKey(username),
        passwordHash,
        name,
        profileImage: DEFAULT_PROFILE_IMAGE,
        groups: [{ groupId: readingGroupId, joinedAt: now }],
        usernameChangedAt: null,
        // Ad otomatik verildi; RoTaKip'te Sayfam kişiye değiştirmesini önerir.
        usernamePending: true,
        lastLoginAt: null,
        createdAt: now
      });
      accountCreated = true;
      await users.insertOne(user);
      return { user, matchedBy: 'auto_created', created: true };
    } catch (error) {
      // Üyelik yazılamadıysa az önce açılan hesap sahipsiz kalmasın.
      if (accountCreated) await accounts.deleteOne({ _id });
      if (error?.code !== 11000 || attempt === MAX_CREATE_ATTEMPTS) throw error;
    }
  }
  return { user: null, reason: 'user_create_failed' };
}

/** Yeniden etkinleşen üyenin grubu hesabın grup dizininde yoksa ekler. */
async function ensureAccountGroup(db, accountId, readingGroupId) {
  await db.collection(ACCOUNTS_COLLECTION).updateOne(
    { _id: accountId, 'groups.groupId': { $ne: readingGroupId } },
    { $push: { groups: { groupId: readingGroupId, joinedAt: new Date() } } }
  );
}

/**
 * Grubun aktif yöneticisini doğrular: yetki users_<readingGroupId>, şifre accounts içindedir.
 * Giriş alanı kullanıcı adı, e-posta veya ad olabilir.
 * @returns {Promise<{success:boolean, username?:string, message?:string}>}
 */
async function verifyGroupAdmin(db, readingGroupId, login, password) {
  const admins = await db.collection(`users_${readingGroupId}`)
    .find({ authority: 'admin', visibility: { $ne: 'pasif' } }, { projection: { _id: 1 } })
    .toArray();
  const accounts = admins.length
    ? await db.collection(ACCOUNTS_COLLECTION)
      .find(
        { _id: { $in: admins.map(admin => admin._id) } },
        { projection: { username: 1, usernameLower: 1, email: 1, name: 1, passwordHash: 1 } }
      )
      .toArray()
    : [];

  const key = usernameKey(login);
  const matches = accounts.filter(account =>
    account.usernameLower === key || account.email === key || usernameKey(account.name) === key
  );
  if (!matches.length) {
    return { success: false, message: 'Bu grup için yönetici bulunamadı veya bilgiler hatalı.' };
  }

  for (const account of matches) {
    if (account.passwordHash && await bcrypt.compare(password, String(account.passwordHash))) {
      return { success: true, username: account.username || account.name || login };
    }
  }
  if (matches.every(account => !account.passwordHash)) {
    return {
      success: false,
      message: 'Bu hesabın şifresi yok (Google ile açılmış). RoTaKip\'te hesabınıza şifre belirleyip tekrar deneyin.'
    };
  }
  return { success: false, message: 'Yönetici adı veya şifre hatalı.' };
}

module.exports = {
  createAccountWithMembership,
  ensureAccountGroup,
  suggestUsernameBase,
  usernameKey,
  verifyGroupAdmin
};
