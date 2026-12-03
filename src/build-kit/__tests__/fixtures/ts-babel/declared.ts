import { Shape } from './effect';

/**
 * Sets its label in the constructor.
 */
class Base {
	declare label: string;

	constructor() {
		this.label = 'base-label-8143';
	}
}

/**
 * Redeclares the label it inherits.
 */
export class Child extends Base {
	declare label: string;
}

export const shaped: Shape = { side: 4 };
