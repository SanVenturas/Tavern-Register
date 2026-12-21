/**
 * 账号的两种状态，也就是账号记录里 registrationStatus 字段的取值。
 * 这些值已经写在数据文件里，不能改。用词见 GLOSSARY.md。
 */
export const AccountStatus = Object.freeze({
    /** 待选服：已建档，还没选服 */
    AWAITING_SELECTION: 'pending_selection',
    /** 已开通：已在某台服务器上开号 */
    PROVISIONED: 'active',
});

/** 账号是否已开通 */
export function isProvisioned(account) {
    return account?.registrationStatus === AccountStatus.PROVISIONED;
}
