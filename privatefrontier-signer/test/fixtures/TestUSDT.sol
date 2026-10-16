// SPDX-License-Identifier: MIT
// A minimal 6-decimal test token standing in for USDT on local test chains (signer test/nodes.js).
// mint() and freeze() are for tests only: freeze() makes transfers from or to an address revert,
// like USDT's blacklist, so a failed (reverted) payout can be tested.
pragma solidity 0.8.26;

contract TestUSDT {
    string public constant name = "Test USDT";
    string public constant symbol = "tUSDT";
    uint8 public constant decimals = 6;
    address public immutable owner;
    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public frozen;
    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor() { owner = msg.sender; }

    function mint(address to, uint256 value) external {
        require(msg.sender == owner, "owner only");
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }
    function freeze(address who, bool on) external {
        require(msg.sender == owner, "owner only");
        frozen[who] = on;
    }
    function transfer(address to, uint256 value) external returns (bool) {
        require(!frozen[msg.sender] && !frozen[to], "frozen");
        require(balanceOf[msg.sender] >= value, "balance");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        emit Transfer(msg.sender, to, value);
        return true;
    }
}
