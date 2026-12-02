export const DEFAULT_LARGE_BODY_ROUTES = [
    '/api/characters/import', '/api/avatars/upload', '/api/images/upload',
    '/api/chats/import', '/api/chats/group/import', '/api/worldinfo/import',
];

const routeKey = value => String(value || '').split('?')[0].replace(/\/+$/, '').toLowerCase();

/** Choose limits inside the existing authentication boundary, before buffering JSON. */
export function createRequestBodyParsers(bodyParser, { limit = '64mb', largeLimit = '500mb', largeRoutes = DEFAULT_LARGE_BODY_ROUTES } = {}) {
    const routes = new Set((Array.isArray(largeRoutes) ? largeRoutes : DEFAULT_LARGE_BODY_ROUTES).map(routeKey));
    const ordinary = [bodyParser.json({ limit }), bodyParser.urlencoded({ extended: true, limit })];
    const large = [bodyParser.json({ limit: largeLimit }), bodyParser.urlencoded({ extended: true, limit: largeLimit })];
    return (req, res, next) => {
        const parsers = routes.has(routeKey(req.path || req.url)) ? large : ordinary;
        parsers[0](req, res, error => error ? next(error) : parsers[1](req, res, next));
    };
}
