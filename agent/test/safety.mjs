// Unit checks for the approval gate's wording rules (English and Vietnamese).
import { riskReason } from '../src/safety.mjs';

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${extra}`}`); };
const risky = (name, href = null) => riskReason({ name, href }, 'example.com');

for (const n of ['Nộp bài', 'Nộp bài'.normalize('NFD'), 'Thanh toán ngay', 'Xóa tài khoản', 'Xoá', 'Đăng xuất', 'Xác nhận', 'Hủy đơn', 'Đặt hàng']) {
  check(`risky (vi): ${n}`, !!risky(n), String(risky(n)));
}
for (const n of ['Đ', 'S', 'Câu 2', 'Đăng nhập', 'Làm bài', 'Tiếp theo', 'Xem đáp án', 'Trang chủ', 'Menu 12']) {
  check(`not risky (vi): ${n}`, risky(n) === null, String(risky(n)));
}
check('risky (en) still works: Delete account', !!risky('Delete account'));
check('"mua" inside another word is not matched', risky('Thành phố Muanông') === null, String(risky('Thành phố Muanông')));

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
