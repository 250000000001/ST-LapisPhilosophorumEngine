import bundle from './world-weather-2d.lpe-pkg.json' with { type: 'json' };

const owner = bundle.manifest.id;
const { weather, calendar } = bundle.data;

export function advanceWorldWeather(api, identity, {
    minutesDelta = 0, moveTo, discoverRegion, sequence,
} = {}) {
    if (!Number.isSafeInteger(minutesDelta) || minutesDelta < 0 ||
        !Number.isSafeInteger(sequence) || sequence < 0) throw new RangeError('Invalid elapsed minutes or forecast sequence');
    if (moveTo !== undefined && ![moveTo?.x, moveTo?.y].every(Number.isSafeInteger)) {
        throw new TypeError('Forecast coordinates must be safe integers');
    }
    if (discoverRegion !== undefined && !bundle.data.regions.some(region => region.id === discoverRegion)) {
        throw new Error('Unknown map region');
    }
    const expectedRevision = api.revision(identity);
    const state = api.read(identity, 'swipe', '/world2d');
    const { minutesPerDay, daysPerSeason } = calendar;
    const minute = (state.day - 1) * minutesPerDay + state.hour * 60 + state.minute + minutesDelta;
    if (!Number.isSafeInteger(minute)) throw new RangeError('Calendar exceeds the safe integer range');
    const dice = api.createDice({ chatId: identity.chatId, branchRevision: api.simulationRevision(identity),
        ruleId: 'world-weather-2d.forecast', sequence, swipeId: identity.swipeId });
    const row = Object.entries(weather.transitions[state.weather]);
    let remaining = dice.roll(row.reduce((sum, [, weight]) => sum + weight, 0), 'weather').value;
    const nextWeather = row.find(([, weight]) => (remaining -= weight) <= 0)[0];
    const commands = Object.entries({
        day: Math.floor(minute / minutesPerDay) + 1,
        hour: Math.floor(minute % minutesPerDay / 60),
        minute: minute % 60,
        seasonMinutes: minute % (minutesPerDay * daysPerSeason),
        weather: nextWeather,
        intensity: weather.intensity[nextWeather],
        ...(moveTo ? { x: moveTo.x, y: moveTo.y } : {}),
    }).map(([path, value]) => ({ op: 'set', path: '/world2d/' + path, value }));
    if (discoverRegion && !state.map.discovered.includes(discoverRegion)) {
        commands.push({ op: 'add', path: '/world2d/map/discovered/-', value: discoverRegion });
    }
    const receipt = api.propose({ identity, owner, key: 'weather:' + sequence, expectedRevision,
        scope: 'swipe', commands });
    return receipt.ok ? { ...receipt, weather: nextWeather, rolls: dice.receipts() } : receipt;
}

export function setWorldWeatherViewport(api, identity, zoom, { key } = {}) {
    return api.propose({ identity, owner, key, expectedRevision: api.revision(identity), scope: 'ephemeral',
        commands: { op: 'set', path: '/world2d/viewport/zoom', value: zoom } });
}
