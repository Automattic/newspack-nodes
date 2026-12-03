class Base {
	x: number | undefined;
	constructor() {
		this.x = 7;
	}
}

class Redeclared extends Base {
	x: number | undefined;
}

const out = globalThis as Record< string, unknown >;
out.redeclaredX = new Redeclared().x;
