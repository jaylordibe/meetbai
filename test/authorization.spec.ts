import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AudiencePolicy } from '../src/authorization/audience.js';
import { visibleToSeries } from '../src/authorization/source-access.js';
import { MeetingSignals } from '../src/meetings/meeting-signals.js';
import { Occurrences } from '../src/meetings/occurrences.js';
import { Fixture } from './support/database.js';

let fixture: Fixture;
beforeAll(async () => {
  ({ fixture } = await Fixture.create());
});
afterAll(() => fixture.database.destroy());

describe('what a series may retrieve', () => {
  it('requires every scope on a source, and hides unscoped sources from everyone', async () => {
    const [finance, product] = [await fixture.scope('finance'), await fixture.scope('product')];
    const financeOnly = await fixture.series({ slug: 'finance-weekly', scopes: [finance] });
    const both = await fixture.series({ slug: 'leadership', scopes: [finance, product] });
    const none = await fixture.series({ slug: 'open-house' });
    await fixture.source('finance', [finance]);
    await fixture.source('product', [product]);
    await fixture.source('finance and product', [finance, product]);
    await fixture.source('unscoped', []);

    const visible = async (seriesId: string) => {
      const rows = await fixture.database
        .selectFrom('source')
        .select('title')
        .where((expression) => visibleToSeries(expression.ref('source.id'), seriesId))
        .orderBy('title')
        .execute();
      return rows.map((row) => row.title);
    };
    expect(await visible(financeOnly)).toEqual(['finance']);
    expect(await visible(both)).toEqual(['finance', 'finance and product', 'product']);
    expect(await visible(none)).toEqual([]);
  });
});

describe('who may hear it', () => {
  const policy = () => new AudiencePolicy(fixture.database);
  const meeting = async (slug: string, audienceRule: 'host_admitted' | 'name_list', expected: string[] = []) => {
    await fixture.series({ slug, audienceRule, expected });
    const occurrences = new Occurrences(fixture.database, new MeetingSignals());
    return (await occurrences.request(slug, 'simulated')).occurrence.id;
  };

  it('refuses while nobody can be seen', async () => {
    const id = await meeting('alpha', 'name_list', ['Dana Reyes']);
    await fixture.present(id, 'Aria (AI)');
    expect(await policy().evaluate(id)).toEqual({ cleared: false, reason: 'participants_unknown' });
  });

  it('accepts listed names however they are written, and names the ones that are not listed', async () => {
    const id = await meeting('bravo', 'name_list', ['dana reyes']);
    await fixture.present(id, 'Aria (AI)', '  DANA   Reyes ');
    expect(await policy().evaluate(id)).toEqual({ cleared: true });
    await fixture.present(id, 'Unknown Caller');
    expect(await policy().evaluate(id)).toEqual({
      cleared: false,
      reason: 'unlisted_participant',
      names: ['Unknown Caller'],
    });
    await fixture.database
      .insertInto('occurrence_admitted_name')
      .values({ occurrence_id: id, normalized_name: 'unknown caller' })
      .execute();
    expect(await policy().evaluate(id)).toEqual({ cleared: true });
  });

  it('does not let a stranger hide behind the agent name', async () => {
    const id = await meeting('charlie', 'name_list', ['dana reyes']);
    await fixture.present(id, 'Aria (AI)', 'aria (ai)', 'Dana Reyes');
    expect(await policy().evaluate(id)).toMatchObject({ cleared: false, reason: 'unlisted_participant' });
  });

  it('trusts the host to admit people only where the operator chose that rule', async () => {
    const id = await meeting('delta', 'host_admitted');
    await fixture.present(id, 'Anyone');
    expect(await policy().evaluate(id)).toEqual({ cleared: true });
  });
});
