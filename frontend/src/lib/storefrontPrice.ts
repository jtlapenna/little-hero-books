import price from '../../../shared/storefront-price.json';

export const BOOK_PRICE_CENTS = price.bookPriceCents;
export const BOOK_PRICE = '$' + (BOOK_PRICE_CENTS / 100).toFixed(2);
