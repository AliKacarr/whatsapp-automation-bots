const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');
const { suggestUsernameBase, usernameKey, verifyGroupAdmin } = require('./accounts');
const { createReadingSync } = require('./readingSync');

const GROUP = 'deneme';
const PHONE = '905550000001';
const LID = '123456789012345';

// Yalnızca bu akışın kullandığı sorguları bilen bellek içi veritabanı.
function createFakeDb({ failInsert = () => null } = {}) {
  const store = new Map();
  const rows = name => store.get(name) || store.set(name, []).get(name);
  const same = (a, b) => String(a) === String(b);
  const read = (doc, path) => path.split('.').reduce(
    (value, key) => Array.isArray(value) ? value.map(item => item[key]) : value?.[key], doc
  );
  const matches = (doc, filter) => Object.entries(filter).every(([path, expected]) => {
    const value = read(doc, path);
    const values = Array.isArray(value) ? value : [value];
    if (expected && typeof expected === 'object' && !(expected instanceof ObjectId)) {
      if ('$in' in expected) return expected.$in.some(item => values.some(v => same(v, item)));
      if ('$ne' in expected) return !values.some(v => same(v, expected.$ne));
      if ('$exists' in expected) return (value !== undefined) === expected.$exists;
      throw new Error(`Desteklenmeyen sorgu: ${JSON.stringify(expected)}`);
    }
    return Array.isArray(expected) ? true : values.some(v => same(v, expected));
  });
  const collection = name => {
    const api = {
      find: filter => {
        let found = rows(name).filter(doc => matches(doc, filter));
        const cursor = { limit: n => { found = found.slice(0, n); return cursor; }, toArray: async () => found };
        return cursor;
      },
      findOne: async filter => rows(name).find(doc => matches(doc, filter)) || null,
      countDocuments: async filter => rows(name).filter(doc => matches(doc, filter)).length,
      insertOne: async doc => {
        const error = failInsert(name, doc);
        if (error) throw error;
        rows(name).push(doc);
      },
      deleteOne: async filter => store.set(name, rows(name).filter(doc => !matches(doc, filter))),
      updateOne: async (filter, update) => {
        const doc = await api.findOne(filter);
        if (!doc) return;
        Object.assign(doc, update.$set);
        for (const [key, value] of Object.entries(update.$push || {})) doc[key].push(value);
      },
      findOneAndUpdate: async (filter, update) => {
        if (!(await api.findOne(filter))) rows(name).push({ ...filter });
        return api.updateOne(filter, update);
      }
    };
    return api;
  };
  return { collection, rows };
}

function createSync(db, enabled = true) {
  return createReadingSync({
    db,
    getGroupConfig: async () => ({
      features: { voteTrackingEnabled: true, pollAutoUserProvisioningEnabled: enabled }
    })
  });
}

async function vote(db, sync, fields = {}) {
  const doc = {
    _id: new ObjectId(), pollId: 'p1', configKey: 'k', groupId: 'g@g.us', readingGroupId: GROUP,
    voterPhone: PHONE, voterLid: LID, pushName: 'Ahmet Yılmaz', selectedOptions: ['20'],
    updatedAt: '2026-12-26 12:00:00', syncVersion: 'v1', ...fields
  };
  db.rows('poll_votes').push(doc);
  return sync.processVote('poll_votes', { _id: doc._id });
}

test('kullanıcı adı RoTaKip kurallarına uyar', () => {
  assert.equal(suggestUsernameBase('Ahmet Yılmaz'), 'ahmet.yilmaz');
  assert.equal(suggestUsernameBase('İsmail Çağrı ŞÜKRÜ'), 'ismail.cagri.sukru');
  assert.equal(suggestUsernameBase('🌸'), 'okur');
  assert.equal(suggestUsernameBase('Admin'), 'okuradmin');
  assert.equal(usernameKey(' İsmail '), 'ismail');
});

test('telefon numarası olan WhatsApp adı boşluksuz rakam olarak kullanıcı adı olur', () => {
  for (const name of ['+90 506 039 69 90', '\u202a+90\u00a0506\u00a0039\u00a069\u00a090\u202c', '0506 039 69 90', '506 039 69 90', '0090 506 039 69 90', '905060396990']) {
    assert.equal(suggestUsernameBase(name), '905060396990');
  }
  assert.equal(suggestUsernameBase('Ali 1990'), 'ali.1990');
  assert.equal(suggestUsernameBase('1990'), '1990');
});

test('yeni oy veren için aynı _id ile hesap ve üyelik açılır', async () => {
  const db = createFakeDb();
  assert.equal((await vote(db, createSync(db))).status, 'synced');

  const [account] = db.rows('accounts');
  const [member] = db.rows(`users_${GROUP}`);
  assert.equal(String(account._id), String(member._id));
  assert.equal(account.username, 'ahmet.yilmaz');
  assert.equal(account.usernameLower, 'ahmet.yilmaz');
  assert.equal(member.username, account.username);
  assert.equal(account.groups[0].groupId, GROUP);
  assert.match(account.passwordHash, /^\$2/);
  // İlk şifre rastgeledir; bilinen hiçbir değer şifre olamaz.
  for (const known of [PHONE, LID, account.username, account.name]) {
    assert.equal(await bcrypt.compare(known, account.passwordHash), false);
  }
  assert.equal(member.phone, PHONE);
  assert.equal(member.voterLid, LID);
  assert.ok(!('userpassword' in member));
  assert.equal(db.rows(`readingstatuses_${GROUP}`)[0].userId, String(account._id));
});

test('ikinci oy yeni hesap açmaz, başka gruptaki ad çakışmaz', async () => {
  const db = createFakeDb();
  const sync = createSync(db);
  db.rows('accounts').push({ _id: new ObjectId(), usernameLower: 'ahmet.yilmaz', groups: [] });
  await vote(db, sync);
  await vote(db, sync, { pollId: 'p2' });
  assert.equal(db.rows('accounts').length, 2);
  assert.equal(db.rows(`users_${GROUP}`).length, 1);
  assert.equal(db.rows(`users_${GROUP}`)[0].username, 'ahmet.yilmaz2');
});

test('ad ve telefon yoksa kullanıcı adı okur olur, LID şifre olmaz', async () => {
  const db = createFakeDb();
  await vote(db, createSync(db), { pushName: null, voterPhone: undefined });
  const [account] = db.rows('accounts');
  assert.equal(account.username, 'okur');
  assert.equal(await bcrypt.compare(LID, account.passwordHash), false);
  assert.equal(db.rows(`users_${GROUP}`)[0].phone, null);
});

test('özellik kapalıyken veya oy geri çekilince hesap açılmaz', async () => {
  const db = createFakeDb();
  await vote(db, createSync(db, false));
  await vote(db, createSync(db), { selectedOptions: [] });
  assert.equal(db.rows('accounts').length, 0);
  assert.equal(db.rows(`users_${GROUP}`).length, 0);
});

test('üyelik yazılamazsa hesap geri alınır', async () => {
  const db = createFakeDb({ failInsert: name => name.startsWith('users_') ? new Error('bağlantı koptu') : null });
  await assert.rejects(vote(db, createSync(db)), /bağlantı koptu/);
  assert.equal(db.rows('accounts').length, 0);
});

test('pasif üye oy verince etkinleşir ve grup hesabına bağlanır', async () => {
  const db = createFakeDb();
  const _id = new ObjectId();
  db.rows('accounts').push({ _id, usernameLower: 'a', groups: [] });
  db.rows(`users_${GROUP}`).push({ _id, name: 'A', phone: PHONE, visibility: 'pasif' });
  await vote(db, createSync(db));
  assert.equal(db.rows(`users_${GROUP}`)[0].visibility, 'aktif');
  assert.deepEqual(db.rows('accounts')[0].groups.map(group => group.groupId), [GROUP]);
});

test('yönetici girişi şifreyi hesaptan, yetkiyi gruptan okur', async () => {
  const db = createFakeDb();
  const passwordHash = await bcrypt.hash('dogru-sifre', 4);
  const add = (username, member, account = {}) => {
    const _id = new ObjectId();
    db.rows('accounts').push({ _id, username, usernameLower: username, name: username, passwordHash, ...account });
    db.rows(`users_${GROUP}`).push({ _id, username, ...member });
  };
  add('yonetici1', { authority: 'admin', visibility: 'aktif' }, { name: 'İsmail Bey', email: 'i@ornek.com' });
  add('uye', { authority: 'member', visibility: 'aktif' });
  add('pasif', { authority: 'admin', visibility: 'pasif' });
  add('google', { authority: 'admin' }, { passwordHash: null });

  const login = (name, pass = 'dogru-sifre', group = GROUP) => verifyGroupAdmin(db, group, name, pass);
  assert.deepEqual(await login('Yonetici1'), { success: true, username: 'yonetici1' });
  assert.equal((await login('ismail bey')).success, true);
  assert.equal((await login('i@ornek.com')).success, true);
  assert.equal((await login('yonetici1', 'yanlis')).success, false);
  assert.equal((await login('yonetici1', 'dogru-sifre', 'baska-grup')).success, false);
  assert.equal((await login('uye')).success, false);
  assert.equal((await login('pasif')).success, false);
  assert.match((await login('google')).message, /Google/);
});
